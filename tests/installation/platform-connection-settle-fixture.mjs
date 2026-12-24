import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

export const connectionSettleUnknownVersion = '20261220350000_connection_settle_unknown'
const settle = 'identity.connection_settle_unknown(text,uuid,uuid,text)'
const operator = 'fixture-operator'
const bounds = "SET LOCAL statement_timeout='2s'; SET LOCAL lock_timeout='250ms'; SET LOCAL transaction_timeout='2s'"
const unbounded = 'SET LOCAL statement_timeout=0; SET LOCAL lock_timeout=0; SET LOCAL transaction_timeout=0'

/** Installs the device settlement of unknown outcomes, then exercises it in one transaction that rolls back every fixture row. */
export async function installConnectionSettleUnknownWithEvidence({ db, query, sql, test }) {
  const result = await query(sql)
  await test('settlement is an owner RPC: authenticated only, security definer, pinned search path', async () => {
    const allowed = async role => (await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') AS allowed", [role, settle])).rows[0].allowed
    assert.equal(await allowed('authenticated'), true)
    for (const role of ['anon', 'service_role']) assert.equal(await allowed(role), false, role)
    const row = (await db.query('SELECT prosecdef,proconfig FROM pg_proc WHERE oid=$1::regprocedure', [settle])).rows[0]
    assert.deepEqual(row, { prosecdef: true, proconfig: ['search_path=pg_catalog'] })
  })

  await db.query('BEGIN')
  try {
    const human = async () => {
      const id = randomUUID()
      await db.query(`INSERT INTO auth.users(id,instance_id,aud,role,email,raw_app_meta_data,raw_user_meta_data,
        confirmation_token,recovery_token,email_change_token_new,email_change,created_at,updated_at)
        VALUES($1,'00000000-0000-0000-0000-000000000000','authenticated','authenticated',$2,
        '{"provider":"email","providers":["email"]}','{}','','','','',now(),now())`, [id, `${id}@connection-settle.invalid`])
      await db.query("INSERT INTO identity.users(id,type,display_name) VALUES($1,'human','Connection settle fixture') ON CONFLICT DO NOTHING", [id])
      return id
    }
    const device = async owner => {
      const id = `settle-${randomUUID()}`
      await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES($1,$2,'fixture','fixture','linux')", [id, owner])
      const runtime = randomUUID()
      await db.query('INSERT INTO identity.runtime_instances(instance_id,device_id,owner_user_id) VALUES($1,$2,$3)', [runtime, id, owner])
      return { id, runtime }
    }
    const as = async (user, action) => {
      await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user, role: 'authenticated' })])
      await db.query('SET LOCAL ROLE authenticated')
      const value = await action()
      await db.query('RESET ROLE')
      return value
    }
    const rpc = (user, name, placeholders, values = []) => as(user, async () =>
      (await db.query(`SELECT identity.${name}(${placeholders}) AS result`, values)).rows[0].result)
    const reject = async (action, code, message) => {
      await db.query('SAVEPOINT settle_expected_error')
      let error
      try { await action() } catch (caught) { error = caught }
      await db.query('ROLLBACK TO settle_expected_error; RELEASE settle_expected_error')
      assert.equal(error?.code, code, error?.message ?? 'expected refusal')
      if (message) assert.equal(error.message, message)
    }
    const cutover = async id => {
      await db.query('SAVEPOINT settle_bounded')
      await db.query(bounds)
      await db.query('SELECT identity.connection_authority_cutover($1,0,$2,NULL,NULL)', [id, operator])
      await db.query(unbounded)
      await db.query('RELEASE settle_bounded')
    }

    const owner = await human(), home = await device(owner), other = await device(owner)
    await cutover(owner)
    const scope = `device:${home.id}`
    const revision = async () => (await rpc(owner, 'connection_snapshot', 'NULL')).revision
    // A save of `account` on this device, then its remove, admitted and reported unknown (a build without observation).
    const unknown = async account => {
      const key = JSON.stringify(['github', account])
      const saved = await rpc(owner, 'connection_commit', '$1,$2,$3,0,$4,$5,$6,$7,$8', [randomUUID(), scope, key, 'save',
        { providerId: 'github', accountId: account, configured: true }, JSON.stringify({ version: 1, providerId: 'github', accountId: account }), home.id, home.runtime])
      const removed = await rpc(owner, 'connection_commit', "$1,$2,$3,$4,'remove','{}',NULL,$5", [randomUUID(), scope, key, saved.revision, home.id])
      const started = await rpc(owner, 'connection_admit', '$1,$2,$3', [home.runtime, await revision(), removed.operationId])
      assert.equal(started.admitted, true)
      await rpc(owner, 'connection_ack', "$1,$2,$3,'CONNECTION_OUTCOME_UNKNOWN',true", [home.runtime, removed.operationId, started.admissionId])
      return { operation: removed.operationId, admission: started.admissionId }
    }
    const run = (runtime, operation, admission, code = null) =>
      rpc(owner, 'connection_settle_unknown', '$1,$2,$3,$4', [runtime, operation, admission, code])
    const barrier = async runtime => rpc(owner, 'connection_admit', '$1,$2,NULL', [runtime, await revision()])
    const state = async operationId => (await db.query(`SELECT status,error_code,terminal_at IS NOT NULL AS terminal,applied_device_id
      FROM identity.connection_operations WHERE operation_id=$1`, [operationId])).rows[0]
    const receipt = async admission => (await db.query('SELECT receipt FROM identity.connection_admissions WHERE admission_id=$1', [admission])).rows[0].receipt

    await test('the original device settles its unknown operation from what it shows; nothing else may', async () => {
      const gone = await unknown('reconnected'), original = await receipt(gone.admission)
      // Every device of the owner is held, as before.
      assert.equal((await barrier(other.runtime)).errorCode, 'CONNECTION_OUTCOME_UNKNOWN')
      for (const code of ['CONNECTION_OUTCOME_UNKNOWN', 'lowercase', '']) await reject(() => run(home.runtime, gone.operation, gone.admission, code), '22023')
      await reject(() => run(home.runtime, gone.operation, null), '22023')
      // Another device of the same owner, an unknown admission, another owner, a stale runtime: refused.
      await reject(() => run(other.runtime, gone.operation, gone.admission, 'CONNECTION_EFFECT_NOT_OBSERVED'), '42501')
      await reject(() => run(home.runtime, gone.operation, randomUUID(), 'CONNECTION_EFFECT_NOT_OBSERVED'), '42501')
      const stranger = await human(), theirs = await device(stranger)
      await cutover(stranger)
      await reject(() => rpc(stranger, 'connection_settle_unknown', '$1,$2,$3,NULL', [theirs.runtime, gone.operation, gone.admission]), '42501')
      await db.query("UPDATE identity.runtime_instances SET last_heartbeat_at=now()-interval '2 minutes' WHERE instance_id=$1", [home.runtime])
      await reject(() => run(home.runtime, gone.operation, gone.admission, 'CONNECTION_EFFECT_NOT_OBSERVED'), '42501')
      await db.query('UPDATE identity.runtime_instances SET last_heartbeat_at=now() WHERE instance_id=$1', [home.runtime])

      // The remove did not show (the account was connected again since): a terminal failure, never a replay.
      const settled = await run(home.runtime, gone.operation, gone.admission, 'CONNECTION_EFFECT_NOT_OBSERVED')
      assert.deepEqual({ ...settled, revision: null }, { operationId: gone.operation, admissionId: gone.admission, revision: null,
        status: 'failed', errorCode: 'CONNECTION_EFFECT_NOT_OBSERVED' })
      assert.deepEqual(await run(home.runtime, gone.operation, gone.admission, 'CONNECTION_EFFECT_NOT_OBSERVED'), settled)
      await reject(() => run(home.runtime, gone.operation, gone.admission), 'PT409', 'Connection settlement differs from its record')
      // applied_device_id is the executing device, as the unknown ack recorded it.
      assert.deepEqual(await state(gone.operation), { status: 'failed', error_code: 'CONNECTION_EFFECT_NOT_OBSERVED', terminal: true, applied_device_id: home.id })
      assert.deepEqual(await receipt(gone.admission), original)
      assert.equal((await barrier(other.runtime)).admitted, true)

      const shown = await unknown('removed')
      assert.equal((await barrier(home.runtime)).errorCode, 'CONNECTION_OUTCOME_UNKNOWN')
      await run(home.runtime, shown.operation, shown.admission)
      assert.deepEqual(await state(shown.operation), { status: 'applied', error_code: null, terminal: false, applied_device_id: home.id })
      assert.equal((await barrier(home.runtime)).admitted, true)
      // Only an outcome currently unknown is settled here.
      await reject(() => run(home.runtime, randomUUID(), shown.admission), '42501')
      // Started and not yet reported: not unknown, so not settled here.
      const key = JSON.stringify(['github', 'in-flight'])
      const saved = await rpc(owner, 'connection_commit', '$1,$2,$3,0,$4,$5,$6,$7,$8', [randomUUID(), scope, key, 'save',
        { providerId: 'github', accountId: 'in-flight', configured: true }, JSON.stringify({ version: 1, providerId: 'github', accountId: 'in-flight' }), home.id, home.runtime])
      const removing = await rpc(owner, 'connection_commit', "$1,$2,$3,$4,'remove','{}',NULL,$5", [randomUUID(), scope, key, saved.revision, home.id])
      const started = await rpc(owner, 'connection_admit', '$1,$2,$3', [home.runtime, await revision(), removing.operationId])
      assert.equal(started.admitted, true)
      await reject(() => run(home.runtime, removing.operationId, started.admissionId), 'PT409', 'Connection operation outcome is not unknown')
      await rpc(owner, 'connection_ack', '$1,$2,$3', [home.runtime, removing.operationId, started.admissionId])

      assert.deepEqual((await db.query(`SELECT outcome,error_code,operator_id,recorded_by FROM identity.connection_unknown_outcome_resolutions
        WHERE owner_user_id=$1 ORDER BY outcome`, [owner])).rows.map(row => [row.outcome, row.error_code, row.operator_id, row.recorded_by]),
      [['applied', null, `device:${home.id}`, 'postgres'], ['failed', 'CONNECTION_EFFECT_NOT_OBSERVED', `device:${home.id}`, 'postgres']])
      assert.deepEqual((await db.query('SELECT operation_id FROM identity.connection_unknown_outcomes($1)', [owner])).rows, [])
    })

    await test('a client without observation never runs a settled operation again', async () => {
      const failed = await unknown('old-client-failed'), applied = await unknown('old-client-applied')
      await run(home.runtime, failed.operation, failed.admission, 'CONNECTION_EFFECT_NOT_OBSERVED')
      await run(home.runtime, applied.operation, applied.admission)
      // An old client reads pending (a terminal failure it skips; the applied one is gone) and admits per operation.
      const pending = await rpc(owner, 'connection_pending', '$1', [home.runtime])
      const listed = pending.changes.filter(change => [failed.operation, applied.operation].includes(change.operationId))
      assert.deepEqual(listed.map(change => [change.operationId, change.status, change.terminal, change.errorCode]),
        [[failed.operation, 'failed', true, 'CONNECTION_EFFECT_NOT_OBSERVED']])
      for (const [operation, reason] of [[failed.operation, 'terminal'], [applied.operation, 'superseded']]) {
        const again = await rpc(owner, 'connection_admit', '$1,$2,$3', [home.runtime, await revision(), operation])
        assert.deepEqual([again.admitted, again.reason], [false, reason])
      }
      assert.equal((await barrier(home.runtime)).admitted, true)
    })
  } finally { await db.query('ROLLBACK') }
  return result
}
