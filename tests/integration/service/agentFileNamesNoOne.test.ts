import { createClient } from '@supabase/supabase-js'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { handleShare, type AttachmentsDeps } from '../../../supabase/functions/_shared/attachments-core'
import { type AttachmentObjectStorage } from '../../../supabase/functions/_shared/object-storage'
import { WORKSPACE_TEXT_MAX_BYTES, workspaceUploadKind } from '../../../supabase/functions/_shared/document-import-core'
import { Fixture } from '../files/support'

// 20261220120000: an agent's group file that is no reply and names no one is refused by the database. The attachments
// function hands that refusal on as a 400 whose code is exactly `recipients_required` (what clients recognize) and whose
// message is the database's own sentence, never the generic 500 that clients retry. The real attachments handler, the
// real RPCs as the signed-in owner acting as their agent; only object storage is absent (a document carries its text).
const api = process.env.GUGU_INTEGRATION_SUPABASE_URL ?? ''
const admin = createClient(api, process.env.GUGU_INTEGRATION_SERVICE_ROLE_KEY ?? '', {
  db: { schema: 'chat' }, auth: { autoRefreshToken: false, persistSession: false },
})
const words = 'Name the members you need a response from in to_user_ids; to just inform without waking anyone, pass [].'
let fx: Fixture, owner: string, agent: string, device: string, group: string, item: string
let deps: AttachmentsDeps
beforeAll(async () => {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(api).hostname)) throw Error('Owned loopback only')
  fx = new Fixture(); await fx.connect()
  const email = `${randomUUID()}@names-no-one.invalid`, password = randomUUID()
  const created = await admin.auth.admin.createUser({ email, password, email_confirm: true })
  if (created.error) throw created.error
  owner = created.data.user!.id
  const client = createClient(api, process.env.VITE_SUPABASE_ANON_KEY ?? '', { db: { schema: 'chat' }, auth: { autoRefreshToken: false, persistSession: false } })
  const login = await client.auth.signInWithPassword({ email, password })
  if (login.error) throw login.error
  agent = randomUUID(); device = `names-no-one-${owner}`
  await fx.admin.query(`INSERT INTO identity.gugu_devices (device_id,user_id,label,hostname,platform) VALUES ($1,$2,'test','fixture','linux')`, [device, owner])
  await fx.admin.query(`INSERT INTO identity.users (id,type,display_name,owner_user_id,device_id) VALUES ($1,'agent','Scribe',$2,$3)`, [agent, owner, device])
  group = await fx.group(owner, [agent])
  item = await fx.file(group, owner, 'release-notes.md', 'text/markdown', 'Build is green.')
  deps = {
    objects: {} as AttachmentObjectStorage, fetch: async () => { throw Error('Unexpected object network request') },
    textFiles: { maxBytes: WORKSPACE_TEXT_MAX_BYTES, classify: workspaceUploadKind },
    userRpc: async (fn, args) => await client.rpc(fn, args),
    serviceRpc: async (fn, args) => await admin.rpc(fn, args),
    documentReplacement: async () => { throw Error('Unexpected replacement') },
    storageSignedUrl: async () => { throw Error('Unexpected legacy read') }, storageRemove: async () => { throw Error('Unexpected object removal') },
    now: () => new Date(), uuid: randomUUID, log: () => {},
  }
})
afterAll(async () => {
  try {
    if (group) await fx.admin.query('DELETE FROM chat.chats WHERE id=$1', [group])
    if (agent) await fx.admin.query(`DELETE FROM identity.users WHERE id=$1 AND type='agent'`, [agent])
    if (device) await fx.admin.query('DELETE FROM identity.gugu_devices WHERE device_id=$1', [device])
    if (owner) { const removed = await admin.auth.admin.deleteUser(owner); if (removed.error) throw removed.error }
  } finally { await fx?.cleanup() }
})

describe('an agent file that names no one, through the attachments function', () => {
  it('is a 400 recipients_required in the database\'s words, and nothing is written', async () => {
    const message = randomUUID()
    const refused = await handleShare(deps, owner, { item_id: item, message_id: message, chat_id: group, sender_user_id: agent }).catch((error) => error)
    expect(refused).toMatchObject({ status: 400, code: 'recipients_required', message: words })
    expect((await fx.admin.query('SELECT count(*)::int AS n FROM chat.messages WHERE id=$1', [message])).rows[0].n).toBe(0)
  })
  it('with [] it is sent, addressed to no one', async () => {
    const message = randomUUID()
    await handleShare(deps, owner, { item_id: item, message_id: message, chat_id: group, sender_user_id: agent, to_user_ids: [] })
    expect((await fx.admin.query('SELECT to_user_ids FROM chat.messages WHERE id=$1', [message])).rows[0].to_user_ids).toEqual([])
  })
})
