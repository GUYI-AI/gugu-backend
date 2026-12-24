import * as Y from 'yjs'
import { applyJson, isJson, parseJsonObject, readText, spliceText } from '@gugu/files-core/content'
import { Denied } from './auth.mjs'

// Only incoming bytes: the Edge keeps the caller-JWT message transaction. F71 owns drain/resume/reopen.
//
// @@@replace-order - `expected_at` is the updated_at the writer read the file at (design I4). The order is
// the guarantee: drain every editor and freeze (F71) → store what they had sent (storeDrained) → compare updated_at in the
// database → apply. An edit that reached the file service before the freeze is stored first and has moved updated_at, so a
// writer that never saw it is refused; one sent after the freeze goes to the next generation. Nothing compares texts.
// @@@legacy-shim - `expected` (a version) is what clients released before one file = one object (20261203000000) name
// instead: the database applies their replacement without a lock. A read-only file is refused by the database.
export async function replaceIncoming({ pool, files, hp, open, itemId, identity, grant, body, storeDrained }) {
  const { key, finish } = body
  const expected = body.expected ?? null, expectedAt = body.expected_at ?? null
  if (typeof key !== 'string' || typeof finish !== 'boolean') throw new Denied('bad-request', 400)
  if (expectedAt === null ? !Number.isSafeInteger(expected) || expected < 1
    : typeof expectedAt !== 'string' || !Number.isFinite(Date.parse(expectedAt)) || expected !== null && (!Number.isSafeInteger(expected) || expected < 1)) {
    throw new Denied('bad-request', 400)
  }
  const stage = async (prepared = null, close = false) => {
    const { rows } = await pool.query('SELECT files_api.replace_stage($1::uuid,$2,$3,$4,$5,$6::jsonb,$7,$8::timestamptz) AS data',
      [itemId, identity.userId, grant.actorId, key, expected, prepared, close, expectedAt]).catch(error => {
        if (error.hint === 'file_read_only') throw new Denied('read-only', 409)
        if (error.hint === 'workspace_version_conflict') {
          throw new Denied('version-conflict', 409, /^\d{4}-\d{2}-\d{2}T/.test(error.detail ?? '') ? { current_updated_at: error.detail } : undefined)
        }
        throw error
      })
    return rows[0].data
  }
  const prior = [...files.docs.values()].find(info => info.itemId === itemId && info.replacement?.key === key)?.replacement
  if (finish) {
    if (prior && (prior.user !== identity.userId || prior.actor !== grant.actorId)) throw new Denied('not-found')
    if (prior) await prior.finish()
    else await stage(null, true)
    return { ok: true }
  }
  const input = await stage()
  if (input.committed) return { ok: true }
  const { dc, grant: current } = await open()
  const name = `${itemId}@${current.epoch}`, document = hp.documents.get(name), info = files.docs.get(name)
  if (!info || !document || info.replacement || info.hot || files.frozen(name)) { await dc.disconnect(); throw new Denied('compacting', 409) }
  let ready, failed, complete, timer, closing
  const prepared = new Promise((resolve, reject) => { ready = resolve; failed = reject })
  const committed = new Promise(resolve => { complete = resolve })
  const job = info.replacement = { key, user: identity.userId, actor: grant.actorId, finish: async () => {
    if (closing) return closing
    closing = stage(null, true).then(result => { complete(result.epoch); return job.done })
      .catch(error => { closing = null; throw error })
    return closing
  } }
  job.done = files.swapGeneration(name, document, async fresh => {
    await storeDrained(name, document)
    await stage()
    if (isJson(grant.contentType) !== isJson(input.document.content_type)) throw new Denied('content-type-changed', 409)
    fresh.transact(() => {
      if (isJson(grant.contentType)) applyJson(fresh.getMap('root'), parseJsonObject(input.document.text))
      else spliceText(fresh.getText('content'), input.document.text)
    })
    await stage({ epoch: current.epoch, text: readText(fresh, grant.contentType), state: Buffer.from(Y.encodeStateAsUpdate(fresh)).toString('hex') })
    // The DB capability expires after 30 seconds. Even if cancellation cannot reach the DB,
    // release after that deadline: the original transaction can no longer consume this preparation.
    timer = setTimeout(() => { void job.finish().catch(() => complete(null)) }, 31_000)
    ready({ ok: true })
    const epoch = await committed
    if (epoch === null) throw new Denied('replacement-aborted', 409)
    return epoch
  }).catch(error => {
    // Editors that did not drain in time: nothing was replaced, and the writer may try again (not a server fault).
    const said = error instanceof Denied ? error : error?.message === 'drain-timeout' ? new Denied('editors-busy', 503) : error
    failed(said)
    throw said
  }).finally(async () => {
    clearTimeout(timer)
    delete info.replacement
    await dc.disconnect()
  })
  // Drain failure is delivered through prepared; keep the completion rejection observed as well.
  void job.done.catch(() => {})
  return await prepared
}
