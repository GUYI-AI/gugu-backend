import { Client } from 'pg'
import { expect, test } from 'vitest'

test('runtime is closed to sessions and API roles; actor and epoch are rechecked on the same claim', async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['127.0.0.1','[::1]','localhost'].includes(url.hostname)) throw Error('disposable loopback PostgreSQL required')
  const db = new Client({ connectionString: url.href })
  await db.connect()
  try {
    await db.query('BEGIN')
    const actor = crypto.randomUUID(), scope = crypto.randomUUID(), op = crypto.randomUUID()
    await db.query("INSERT INTO auth.users(id,raw_app_meta_data,raw_user_meta_data) VALUES ($1,'{}','{}')",[actor])
    const { account_id: host } = (await db.query(
      "SELECT * FROM managed_runtime.new_host($1,'isolated','lab','local')",[scope])).rows[0]
    const agent = (await db.query("SELECT managed_runtime.new_agent($1,'worker') id",[host])).rows[0].id
    const check = await db.query(`SELECT identity.account_session_is_valid($1,NULL) AS interactive,
      identity.account_session_is_valid($2,NULL) AS personal,
      EXISTS(SELECT FROM gugu_install.capabilities WHERE name='managed_host') AS enabled,
      EXISTS(SELECT FROM unnest(ARRAY['authenticated','anon','service_role']) r
        WHERE has_schema_privilege(r,'managed_runtime','usage')) AS exposed`,[host,actor])
    expect(check.rows[0]).toEqual({ interactive:false, personal:true, enabled:false, exposed:false })
    async function denied(sql: string, params: string[]) {
      await db.query('SAVEPOINT denied')
      await expect(db.query(sql,params)).rejects.toMatchObject({ code:'42501' })
      await db.query('ROLLBACK TO denied')
    }
    const queue = "SELECT managed_runtime.enqueue($1,$2,$3,'only this input') id"
    await denied('INSERT INTO auth.sessions(id,user_id) VALUES(gen_random_uuid(),$1)',[host])
    await denied(queue,[agent,actor,op])
    await db.query(`CREATE OR REPLACE FUNCTION managed_runtime.authorized(p_scope uuid,p_agent text,p_actor uuid,p_chat text)
      RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$SELECT true$$`)
    const id = (await db.query(queue,[agent,actor,op])).rows[0].id
    expect((await db.query(queue,[agent,actor,op])).rows[0].id).toBe(id)
    const claim = async () => (await db.query('SELECT managed_runtime.claim($1) c',[host])).rows[0].c.command
    const cmd = await claim()
    expect(cmd.id).toBe(id)
    expect(await claim()).toBeNull()
    const renew = 'SELECT managed_runtime.renew($1,1,$2,$3) r'
    await denied(renew,[host,id,crypto.randomUUID()])
    expect((await db.query(renew,[host,id,cmd.claim_id])).rows[0].r.ttl_ms).toBe(30000)
    await db.query("UPDATE managed_runtime.agents SET epoch=epoch+1 WHERE agent_id=$1",[agent])
    await denied(renew,[host,id,cmd.claim_id])
    expect(await claim()).toBeNull()
    expect((await db.query('SELECT state FROM managed_runtime.jobs WHERE id=$1',[id])).rows[0].state).toBe('cancelled')
  } finally { await db.query('ROLLBACK'); await db.end() }
})
