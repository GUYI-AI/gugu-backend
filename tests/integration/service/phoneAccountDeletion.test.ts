import { randomUUID, createHash } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'
import { beginDeletionFixture, endDeletionFixture } from './accountDeletionFixtureLock'

let db: pg.Client
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const consent = 'immediate-forfeit-v1'
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('Disposable loopback database required')
  db = new pg.Client({ connectionString: url.href }); await db.connect()
})
beforeEach(async () => { await beginDeletionFixture(db) }, 25_000)
afterEach(async () => { await endDeletionFixture(db) })
afterAll(async () => { await db?.end() })

/** An account made by Auth's phone sign-in: a confirmed number, stored without the "+", and no email. */
async function phoneUser(email: string | null = null) {
  const user = randomUUID(), session = randomUUID(), phone = `86139${user.replace(/\D/g, '').padEnd(8, '0').slice(0, 8)}`
  await db.query(`INSERT INTO auth.users(id,aud,role,phone,phone_confirmed_at,email,email_confirmed_at,raw_app_meta_data,created_at)
    VALUES($1,'authenticated','authenticated',$2,now(),$3::text,CASE WHEN $3::text IS NULL THEN NULL ELSE now() END,'{"provider":"phone"}',now())`, [user, phone, email])
  await db.query('INSERT INTO auth.sessions(id,user_id,created_at,updated_at) VALUES($1,$2,now(),now())', [session, user])
  await db.query('UPDATE account_deletion_private.access SET test_only=true,test_user_id=$1', [user])
  return { user, session, phone }
}
async function legacy(action: string, args: Record<string, string | null>) {
  const names = ['p_user_id', 'p_session_id', 'p_request_id', 'p_receipt_digest', 'p_email_digest', 'p_consent_version', 'p_lease_token']
  return (await db.query(`SELECT public.account_deletion_flow(p_action:=$1,${names.map((n, i) => `${n}:=$${i + 2}`).join(',')}) r`,
    [action, ...names.map(n => args[n] ?? null)])).rows[0].r
}
const legacyArgs = (f: { user: string; session: string }, address: string) => ({ p_user_id: f.user, p_session_id: f.session,
  p_email_digest: hash(address), p_receipt_digest: hash(randomUUID()), p_consent_version: consent })
async function operation(action: string, args: Record<string, string | number | null>) {
  const names = ['p_operation_digest', 'p_receipt_digest', 'p_user_id', 'p_session_id', 'p_email_digest', 'p_consent_version', 'p_generation',
    'p_confirmation_id', 'p_lease_token', 'p_device_id', 'p_native_generation', 'p_server_generation']
  return (await db.query(`SELECT public.account_deletion_operation_flow(p_action:=$1,${names.map((n, i) => `${n}:=$${i + 2}`).join(',')}) r`,
    [action, ...names.map(n => args[n] ?? null)])).rows[0].r
}
const address = async (user: string) => (await db.query('SELECT account_deletion_private.sign_in_address(u) a FROM auth.users u WHERE id=$1', [user])).rows[0].a

describe('account deletion for an account that signs in with a phone number (20261225010000)', () => {
  it('takes what the account was made with, and never the placeholder', async () => {
    const f = await phoneUser('u-alias@machine.gugu.invalid')
    expect(await address(f.user)).toBe(f.phone)
    const email = `${f.user}@Mixed.invalid`
    await db.query('UPDATE auth.users SET email=$2 WHERE id=$1', [f.user, email])
    expect(await address(f.user)).toBe(f.phone) // an email attached to a phone account
    await db.query(`UPDATE auth.users SET raw_app_meta_data='{"provider":"email"}' WHERE id=$1`, [f.user])
    expect(await address(f.user)).toBe(email.toLowerCase()) // a number attached to an email account
    await db.query(`UPDATE auth.users SET email='u-alias2@machine.gugu.invalid' WHERE id=$1`, [f.user])
    expect(await address(f.user)).toBe(f.phone)
    await db.query('UPDATE auth.users SET phone_confirmed_at=NULL, email_confirmed_at=NULL WHERE id=$1', [f.user])
    expect(await address(f.user)).toBeNull()
    for (const role of ['anon', 'authenticated', 'service_role']) {
      expect((await db.query(`SELECT has_function_privilege($1,'account_deletion_private.sign_in_address(auth.users)','EXECUTE') a`, [role])).rows[0].a).toBe(false)
    }
  })

  it('admits the single-device flow on the number and refuses a number that changed after the code', async () => {
    const f = await phoneUser(), args = legacyArgs(f, f.phone)
    expect((await legacy('begin', { ...args, p_email_digest: hash('8613900000000') })).ok).toBe(false)
    const begun = await legacy('begin', args); expect(begun.ok).toBe(true)
    const challenge = { ...args, p_request_id: begun.request.request_id }
    expect((await legacy('sent', { p_request_id: challenge.p_request_id })).ok).toBe(true)
    const attempt = await legacy('attempt', challenge); expect(attempt.ok).toBe(true)
    await db.query('SAVEPOINT changed_number')
    await db.query("UPDATE auth.users SET phone='8613700000000' WHERE id=$1", [f.user])
    expect((await legacy('verified', { p_request_id: challenge.p_request_id, p_lease_token: attempt.lease_token })).error).toBe('authorization_expired')
    await db.query('ROLLBACK TO SAVEPOINT changed_number')
    expect((await legacy('verified', { p_request_id: challenge.p_request_id, p_lease_token: attempt.lease_token })).request.state).toBe('processing')
  })

  it('keeps an email account on its email after a number is attached', async () => {
    const f = await phoneUser(), email = `${f.user}@kept.invalid`
    await db.query(`UPDATE auth.users SET raw_app_meta_data='{"provider":"email"}', email=$2, email_confirmed_at=now() WHERE id=$1`, [f.user, email])
    expect((await legacy('begin', legacyArgs(f, f.phone))).ok).toBe(false)
    expect((await legacy('begin', legacyArgs(f, email))).ok).toBe(true)
  })

  it('registers the device, seals it and sends the code for the operation flow', async () => {
    const f = await phoneUser(), machine = randomUUID(), device = `phone-${machine}-${f.user}`
    await db.query('UPDATE account_deletion_private.operation_access SET enabled=true')
    await db.query('UPDATE account_deletion_private.device_preparation_access SET enabled=true')
    await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: f.user, session_id: f.session, role: 'authenticated' })])
    await db.query(`INSERT INTO identity.gugu_devices(device_id,user_id,machine_id,tier,label,hostname,platform,auth_session_id,capabilities)
      VALUES($1,$2,$3,'fixture','phone','phone','android',$4,'{"host_kind":"phone","runtimes":["pi"],"actions":{"actions":[]}}')`, [device, f.user, machine, f.session])
    const args = { p_operation_digest: hash(randomUUID()), p_receipt_digest: hash(randomUUID()), p_user_id: f.user, p_session_id: f.session,
      p_email_digest: hash(f.phone), p_consent_version: consent, p_generation: 1, p_native_generation: randomUUID(), p_server_generation: null, p_confirmation_id: randomUUID() }
    expect((await operation('register', args)).ok).toBe(true)
    const prepared = await operation('prepare_device', { ...args, p_device_id: device })
    expect(prepared.preparation.prepared).toBe(true)
    const sealed = { ...args, p_server_generation: prepared.preparation.server_generation }
    const begun = await operation('begin', sealed); expect(begun.dispatch_required).toBe(true)
    expect((await operation('sent', { ...sealed, p_lease_token: begun.lease_token })).ok).toBe(true)
  })

  it('leaves no number in Auth audit records once the account is deleted', async () => {
    const f = await phoneUser(), own = randomUUID(), admin = randomUUID()
    const entry = (id: string, payload: unknown) => db.query('INSERT INTO auth.audit_log_entries(id,payload,created_at,ip_address) VALUES($1,$2,now(),$3)', [id, JSON.stringify(payload), ''])
    await entry(own, { actor_id: f.user, actor_username: f.phone, action: 'login' })
    await entry(admin, { actor_id: '00000000-0000-0000-0000-000000000000', actor_username: 'service_role', action: 'user_deleted', traits: { user_id: f.user, user_phone: f.phone, user_email: '' } })
    await db.query('DELETE FROM auth.users WHERE id=$1', [f.user])
    // Personal fields are removed by the scheduled redaction job, not by the DELETE itself; it matches these records by ID.
    const job = (await db.query('SELECT id FROM identity.account_audit_redaction_jobs WHERE source_subject_id=$1', [f.user])).rows[0]
    for (let i = 0; i < 100; i++) {
      const state = (await db.query('SELECT identity.process_account_audit_redaction($1,1000) r', [job.id])).rows[0].r.state
      if (['waiting_rescan', 'closed', 'manual_review', 'retry_wait'].includes(state)) break
    }
    const kept = await db.query('SELECT payload::text p FROM auth.audit_log_entries WHERE id=ANY($1::uuid[])', [[own, admin]])
    expect(kept.rows).toHaveLength(2)
    for (const { p } of kept.rows) expect(p).not.toContain(f.phone)
  })

  it('goes back to email only when the release is rolled back', async () => {
    await rewindLaterReleases(db, { through: 'rollback-sign-in-by-phone.sql' })
    expect((await db.query(`SELECT to_regprocedure('account_deletion_private.sign_in_address(auth.users)') f`)).rows[0].f).toBeNull()
    const f = await phoneUser()
    expect((await legacy('begin', legacyArgs(f, f.phone))).ok).toBe(false)
    const email = `${f.user}@back.invalid`
    await db.query('UPDATE auth.users SET email=$2, email_confirmed_at=now() WHERE id=$1', [f.user, email])
    expect((await legacy('begin', legacyArgs(f, email))).ok).toBe(true)
  })
})
