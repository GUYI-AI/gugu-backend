import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'

// 20261225150000_line_first_agent_lifecycle: creating, archiving and removing an agent take the lines of its chats before
// the rows of the agent and its owner (gugu-dev#2284). Each pair queues behind a session that holds the group's line, the
// first call first, so an order that crosses deadlocks every time (40P01).
//
// The official cloud service counts each owner's agents in triggers on identity.users: every creation, archive and removal
// writes that owner's one row. The community has no such row, so `agent_line_counts` stands in for it here.
const RELEASE = '20261225150000_line_first_agent_lifecycle'
const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
let admin: pg.Client
const open = async () => { const client = new pg.Client({ connectionString: url.href }); await client.connect(); return client }
const pidOf = async (client: pg.Client) => (await client.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]!.pid
const owners: string[] = []

beforeAll(async () => {
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('agentLifecycleLineFirst requires disposable loopback PostgreSQL')
  }
  admin = await open()
  await admin.query(`CREATE TABLE public.agent_line_counts(owner text PRIMARY KEY, changes bigint NOT NULL);
    CREATE FUNCTION public.agent_line_count() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
    BEGIN
      IF NEW.type = 'agent' AND (TG_OP = 'INSERT' OR OLD.removed_at IS DISTINCT FROM NEW.removed_at
          OR OLD.session_archived_at IS DISTINCT FROM NEW.session_archived_at) THEN
        INSERT INTO public.agent_line_counts VALUES (NEW.owner_user_id, 1)
          ON CONFLICT (owner) DO UPDATE SET changes = public.agent_line_counts.changes + 1;
      END IF;
      RETURN NULL;
    END $$;
    CREATE TRIGGER zz_agent_line_count AFTER INSERT OR UPDATE ON identity.users FOR EACH ROW EXECUTE FUNCTION public.agent_line_count()`)
})
afterAll(async () => {
  await admin.query('DROP TRIGGER zz_agent_line_count ON identity.users; DROP FUNCTION public.agent_line_count(); DROP TABLE public.agent_line_counts')
  await admin.query('DELETE FROM chat.chats WHERE source_chat_id IN (SELECT id FROM chat.chats WHERE creator_user_id=ANY($1::text[]))', [owners])
  await admin.query('DELETE FROM chat.chats WHERE creator_user_id=ANY($1::text[])', [owners])
  await admin.query('DELETE FROM identity.users WHERE owner_user_id=ANY($1::text[])', [owners])
  await admin.query('DELETE FROM identity.gugu_devices WHERE user_id=ANY($1::uuid[])', [owners])
  await admin.query('DELETE FROM auth.users WHERE id=ANY($1::uuid[])', [owners])
  await admin.end()
})

type Call = (client: pg.Client) => Promise<string>
interface World { owner: string; device: string; agent: string; group: string }
async function device(owner: string) {
  const id = 'line-' + randomUUID()
  await admin.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ($1,$2,'t','t','linux')", [id, owner])
  return id
}
async function agent(owner: string, on: string) {
  const id = randomUUID()
  await admin.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES ($1,'agent',$4,$2,$3)", [id, owner, on, 'A ' + id.slice(0, 8)])
  return id
}
async function group(owner: string, agents: string[]) {
  const id = randomUUID()
  await admin.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES ($1,'group','Lines',$2)", [id, owner])
  await admin.query("INSERT INTO chat.chat_members(chat_id,user_id,role) SELECT $1,u,CASE WHEN u=$2 THEN 'owner' ELSE 'member' END FROM unnest($3::text[]) u", [id, owner, [owner, ...agents]])
  return id
}
async function world(): Promise<World> {
  const owner = randomUUID()
  owners.push(owner)
  await admin.query("INSERT INTO auth.users(id,aud,role,email) VALUES ($1,'authenticated','authenticated',$2)", [owner, `${owner}@lines.example.invalid`])
  const on = await device(owner), first = await agent(owner, on)
  return { owner, device: on, agent: first, group: await group(owner, [first]) }
}

/** One API call in its own transaction: the first value it returns, or the SQLSTATE and message it failed with. */
const call = (owner: string, sql: string, params: unknown[]): Call => async client => {
  await client.query('BEGIN')
  try {
    await client.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: owner, role: 'authenticated' })])
    await client.query('SET LOCAL ROLE authenticated')
    const { rows } = await client.query<{ said: unknown }>(sql, params)
    await client.query('COMMIT')
    return String(rows[0]?.said ?? 'done')
  } catch (error) {
    await client.query('ROLLBACK')
    return `${(error as { code?: string }).code} ${(error as Error).message}`
  }
}
const create = (w: World, on = w.device, into = w.group) => call(w.owner,
  "SELECT chat_status said FROM identity.provision_agent_in_chat($1,'New','serial','claude-code',$2,NULL,$3,false)", [randomUUID(), on, into])
const createInProject = (w: World, id: string = randomUUID()) => call(w.owner,
  "SELECT prior_group_state said FROM identity.provision_taskpage_agent($1,'New','serial','claude-code',$2,NULL,$3,$4,'Lines')", [id, w.device, w.group, randomUUID()])
const createBot = (w: World) => call(w.owner, "SELECT 'joined' said FROM identity.create_group_bot_v2($1,'Bot',NULL,true)", [w.group])
const archive = (w: World, id = w.agent) => {
  const at = new Date().toISOString()
  return call(w.owner, "SELECT 'archived' said FROM identity.set_agent_session_archival($1,$2,$3,1,$4,$5)",
    [id, w.device, randomUUID(), at, JSON.stringify([{ id: randomUUID(), archived_at: at }])])
}
const remove = (w: World) => call(w.owner, "SELECT 'removed' said FROM identity.remove_owned_agent($1)", [w.agent])
const removeDevice = (w: World, id: string) => call(w.owner, "SELECT 'removed' said FROM identity.remove_device($1,true)", [id])
const openTopic = (w: World) => call(w.owner, "SELECT 'opened' said FROM chat.create_topic($1,NULL,'T',ARRAY[$2])", [w.group, w.agent])

async function waits(pid: number, ended: () => string | undefined) {
  for (const until = Date.now() + 5_000; Date.now() < until;) {
    if ((await admin.query<{ n: number }>('SELECT cardinality(pg_blocking_pids($1)) n', [pid])).rows[0]!.n > 0) return
    if (ended() !== undefined) throw new Error('the call ended before it waited: ' + ended())
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('the call never waited')
}
/** Both calls wait, the first ahead of the second, while another session holds the line of `line`. */
async function behindTheLine(line: string, first: Call, second: Call) {
  const [holder, a, b] = [await open(), await open(), await open()]
  try {
    await holder.query('BEGIN')
    await holder.query('SELECT chat.lock_lines(ARRAY[$1])', [line])
    const said: string[] = []
    const start = async (client: pg.Client, run: Call, at: number) => {
      const pid = await pidOf(client)
      const running = run(client).then(answer => (said[at] = answer))
      await waits(pid, () => said[at])
      return { running } // held in an object: returned bare, awaiting start would await the call itself
    }
    const calls = [await start(a, first, 0), await start(b, second, 1)]
    await holder.query('COMMIT')
    return await Promise.all(calls.map(each => each.running))
  } finally { await Promise.all([holder, a, b].map(client => client.end())) }
}

describe('creating an agent beside the end of another agent of the same owner', () => {
  it.each([
    ['archived', 'in a chat', 'joined', archive, create], ['removed', 'in a chat', 'joined', remove, create],
    ['archived', 'in a project group', 'active', archive, createInProject], ['removed', 'in a project group', 'active', remove, createInProject],
    ['archived', 'as a group bot', 'joined', archive, createBot], ['removed', 'as a group bot', 'joined', remove, createBot],
  ] as const)('one is %s, then a new one is created %s: %s', async (ended, _, joined, end, born) => {
    const w = await world()
    expect(await behindTheLine(w.group, end(w), born(w))).toEqual([ended, joined])
    expect(await behindTheLine(w.group, born(w), createBot(w)), 'two creations').toEqual([joined, 'joined'])
  })

  it.each([['archived', archive], ['removed', remove]] as const)('a new one joins, then one is %s', async (ended, end) => {
    const w = await world()
    expect(await behindTheLine(w.group, create(w), end(w))).toEqual(['joined', ended])
  })
})

describe('ending an agent while a chat takes it in', () => {
  it.each([['archived', archive], ['removed', remove]] as const)('a topic opens with it, then it is %s', async (ended, end) => {
    const w = await world()
    expect(await behindTheLine(w.group, openTopic(w), end(w))).toEqual(['opened', ended])
  })

  it.each([['archival', archive], ['removal', remove]] as const)('the %s holds the line of a chat it joined meanwhile', async (_, end) => {
    const w = await world(), other = await group(w.owner, [])
    const [joiner, ending, later] = [await open(), await open(), await open()]
    try {
      await joiner.query('BEGIN')
      await joiner.query('SELECT chat.lock_lines(ARRAY[$1])', [other])
      await joiner.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'member')", [other, w.agent])
      // The end of the agent waits for the join, after it read the agent's chats. Its transaction stays open once it is done.
      let said: string | undefined
      const pid = await pidOf(ending)
      const kept = new Proxy(ending, { get: (target, key) => key !== 'query' ? Reflect.get(target, key)
        : (sql: string, params?: unknown[]) => sql === 'COMMIT' ? Promise.resolve({ rows: [] }) : target.query(sql, params) })
      const running = end(w)(kept).then(answer => (said = answer))
      await waits(pid, () => said)
      await joiner.query('COMMIT')
      expect(await running).toMatch(/^(archived|removed)$/)
      expect((await later.query("SELECT pg_try_advisory_xact_lock(hashtextextended('chat:line:' || $1, 0)) free", [other])).rows).toEqual([{ free: false }])
      await ending.query('ROLLBACK')
    } finally { await Promise.all([joiner, ending, later].map(client => client.end())) }
  })
})

describe('the one crossing left: a chat joined during the wait, whose line someone holds to take the agent in once more', () => {
  // The end of the agent asks for that chat's line after it holds the liveness row, and the other call holds the line and
  // asks for the row. The database gives up on one of them; run again it finds the agent as the other call left it.
  it.each([['archived', archive], ['removed', remove]] as const)('one call is undone as a whole and can be made again: %s', async (ended, end) => {
    const w = await world(), other = await group(w.owner, [])
    const [joiner, ending, taking] = [await open(), await open(), await open()]
    try {
      await joiner.query('BEGIN')
      await joiner.query('SELECT chat.lock_lines(ARRAY[$1])', [other])
      await joiner.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'member')", [other, w.agent])
      const said: string[] = []
      const start = async (client: pg.Client, run: Call, at: number) => {
        const pid = await pidOf(client)
        const running = run(client).then(answer => (said[at] = answer))
        await waits(pid, () => said[at])
        return { running }
      }
      const take = openTopic({ ...w, group: other })
      const calls = [await start(ending, end(w), 0), await start(taking, take, 1)]
      await joiner.query('COMMIT')
      const [ending1, taking1] = await Promise.all(calls.map(each => each.running))
      const gaveUp = [ending1!, taking1!].filter(answer => answer.startsWith('40P01 '))
      expect(gaveUp.length, `${ending1} | ${taking1}`).toBe(1)
      if (ending1!.startsWith('40P01 ')) {
        expect(taking1).toBe('opened')
        expect(await end(w)(ending)).toBe(ended)
      } else {
        expect(ending1).toBe(ended)
        expect(await take(taking), 'the agent is no longer there to take in').not.toMatch(/^(opened|40P01)/)
      }
      const { rows } = await admin.query('SELECT session_archived_at IS NOT NULL OR removed_at IS NOT NULL ended FROM identity.users WHERE id=$1', [w.agent])
      expect(rows).toEqual([{ ended: true }])
    } finally { await Promise.all([joiner, ending, taking].map(client => client.end())) }
  })
})

describe('a creation holds the line of a chat its caller is in, and of no other', () => {
  /** Whether the line of `chat` is held once the new agent waits for its owner's counted row, and what the call says. */
  const whileCreating = async (owner: string, chat: string, run: Call) => {
    const [holder, client, probe] = [await open(), await open(), await open()]
    try {
      await holder.query('BEGIN')
      await holder.query('SELECT 1 FROM public.agent_line_counts WHERE owner=$1 FOR UPDATE', [owner])
      const pid = await pidOf(client)
      let said: string | undefined
      const running = run(client).then(answer => (said = answer))
      await waits(pid, () => said)
      const { rows } = await probe.query<{ free: boolean }>("SELECT pg_try_advisory_xact_lock(hashtextextended('chat:line:' || $1, 0)) free", [chat])
      await holder.query('COMMIT')
      return { held: !rows[0]!.free, said: await running }
    } finally { await Promise.all([holder, client, probe].map(each => each.end())) }
  }

  it.each([
    ['in a chat', create, 'joined', 'P0001 actor_not_member'],
    ['in a project group', createInProject, 'active', 'foreign'],
    ['as a group bot', createBot, 'joined', 'P0001 actor_not_member'],
  ] as const)('%s', async (_, born, member, outsider) => {
    const w = await world(), other = await world()
    expect(await whileCreating(w.owner, w.group, born(w))).toEqual({ held: true, said: member })
    expect(await whileCreating(w.owner, other.group, born({ ...w, group: other.group }))).toEqual({ held: false, said: outsider })
  })

  it('in a topic the caller is not in yet, of a group the caller is in', async () => {
    const w = await world(), member = await world(), client = await open()
    try {
      await admin.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'member')", [w.group, member.owner])
      expect(await openTopic(w)(client)).toBe('opened')
      const topic = (await admin.query<{ id: string }>('SELECT id FROM chat.chats WHERE source_chat_id=$1', [w.group])).rows[0]!.id
      expect(await whileCreating(member.owner, w.group, create(member, member.device, topic))).toEqual({ held: true, said: 'joined' })
    } finally { await client.end() }
  })
})

describe('removing a computer', () => {
  it('beside the archive of an agent in the group of its second agent', async () => {
    const w = await world(), old = await device(w.owner)
    const [one, two] = [await agent(w.owner, old), await agent(w.owner, old)].sort()
    await group(w.owner, [one!])
    const second = await group(w.owner, [two!, w.agent])
    expect(await behindTheLine(second, archive(w), removeDevice(w, old))).toEqual(['archived', 'removed'])
  })

  it('beside another computer whose agents share its groups in the other order', async () => {
    const w = await world(), [left, right] = [await device(w.owner), await device(w.owner)]
    const [a, b, c, d] = (await Promise.all([left, left, right, right].map(on => agent(w.owner, on))))
    const [l1, l2] = [a!, b!].sort(), [r1, r2] = [c!, d!].sort()
    const shared = [await group(w.owner, [l1!, r2!]), await group(w.owner, [l2!, r1!])].sort()
    expect(await behindTheLine(shared[0]!, removeDevice(w, left), removeDevice(w, right))).toEqual(['removed', 'removed'])
  })

  it('beside the creation of an agent on it, whichever is first', async () => {
    const w = await world()
    const old = await device(w.owner), there = await group(w.owner, [await agent(w.owner, old)])
    expect(await behindTheLine(there, create(w, old, there), removeDevice(w, old))).toEqual(['joined', 'removed'])
    const next = await device(w.owner), here = await group(w.owner, [await agent(w.owner, next)])
    const [removed, refused] = await behindTheLine(here, removeDevice(w, next), create(w, next, here))
    expect([removed, refused]).toEqual(['removed', `P0001 device_id ${next} is not owned by current user`])
  })
})

describe('a creation the database gave up on', () => {
  it('fails as a whole, and the same call made again joins the group', async () => {
    const w = await world(), id = randomUUID(), holder = await open(), client = await open()
    try {
      await holder.query('BEGIN')
      await holder.query('SELECT 1 FROM chat.chats WHERE id=$1 FOR UPDATE', [w.group])
      await client.query("SET lock_timeout='200ms'")
      expect(await createInProject(w, id)(client)).toMatch(/^55P03 /)
      expect((await admin.query('SELECT 1 FROM identity.users WHERE id=$1', [id])).rows).toEqual([])
      await holder.query('ROLLBACK')
      expect(await createInProject(w, id)(client)).toBe('active')
    } finally { await Promise.all([holder, client].map(each => each.end())) }
  })

  it('a group that refuses the agent is still reported, and the agent exists', async () => {
    const w = await world(), id = randomUUID(), client = await open()
    try {
      await admin.query("UPDATE chat.chats SET status='archived' WHERE id=$1", [w.group])
      expect(await createInProject(w, id)(client)).toBe('join_failed:group_archived')
      expect((await admin.query('SELECT type FROM identity.users WHERE id=$1', [id])).rows).toEqual([{ type: 'agent' }])
    } finally { await client.end() }
  })
})

it('an agent\'s liveness row is locked in one place, after its lines', async () => {
  const { rows } = await admin.query<{ fn: string }>(`SELECT n.nspname || '.' || p.proname fn FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND p.prosrc ~* 'identity\\.member_liveness[^;]*?\\mfor (no key )?update' ORDER BY 1`)
  // purge_owned_agent_history takes agents that are already removed: nothing joins or archives those.
  expect(rows.map(row => row.fn)).toEqual(['chat_private.lock_agents', 'identity.purge_owned_agent_history'])
})

it('the release changes six functions and adds one; the rollback puts every function back', async () => {
  const functions = async () => new Map((await admin.query<{ fn: string; is: string }>(`SELECT p.oid::regprocedure::text fn,
      concat_ws(E'\\n', pg_get_functiondef(p.oid), p.proowner::regrole, p.proacl, obj_description(p.oid, 'pg_proc')) "is"
    FROM pg_proc p WHERE p.prokind IN ('f','p') AND p.pronamespace IN (SELECT oid FROM pg_namespace WHERE nspname IN ('identity','chat','chat_private'))`)).rows.map(row => [row.fn, row.is]))
  await admin.query('BEGIN')
  try {
    await rewindLaterReleases(admin, RELEASE)
    const after = await functions()
    await rewindLaterReleases(admin, { through: 'rollback-line-first-agent-lifecycle.sql' })
    const before = await functions()
    const changed = [...after].filter(([fn, is]) => before.get(fn) !== is).map(([fn]) => fn.replace(/\(.*/, ''))
    expect(changed.sort()).toEqual(['chat_private.lock_agents', 'identity.archive_user', 'identity.create_group_bot_v2', 'identity.provision_agent_in_chat',
      'identity.provision_taskpage_agent', 'identity.remove_device', 'identity.set_agent_session_archival'])
    expect([...before.keys()].filter(fn => !after.has(fn))).toEqual([])
    const rest = (definition: string) => definition.slice(definition.lastIndexOf('$function$'))
    for (const [fn, is] of before) expect(rest(after.get(fn)!), fn).toBe(rest(is)) // owner, grants, comment
    await admin.query(readFileSync(new URL(`../../../supabase/migrations/${RELEASE}.sql`, import.meta.url), 'utf8'))
    expect(await functions()).toEqual(after)
  } finally { await admin.query('ROLLBACK') }
})

it('a topic webhook waiting for a recipient device leaves the source line free and rechecks departure', async () => {
  const w = await world()
  await admin.query("UPDATE identity.users SET desired_status='online' WHERE id=$1", [w.agent])
  const topic = await call(w.owner, "SELECT chat_id said FROM chat.create_topic($1,NULL,'T',ARRAY[$2])", [w.group, w.agent])(admin)
  const hook = await call(w.owner, "SELECT id said FROM chat.group_webhook_create($1,'CI',ARRAY[$2],$3)", [topic, w.agent, w.owner])(admin)
  const holder = await open(), sender = await open()
  try {
    await holder.query('BEGIN')
    await holder.query('SELECT 1 FROM identity.gugu_devices WHERE device_id=$1 FOR UPDATE', [w.device])
    const pid = await pidOf(sender)
    let ended: string | undefined
    const sending = sender.query("SELECT chat.webhook_post(token,'pending','build') result FROM chat.group_webhooks WHERE id=$1", [hook])
      .then(({ rows }) => { ended = 'posted'; return rows[0]?.result }, err => { ended = err.code; return err.code })
    await waits(pid, () => ended)
    // A device removal must be able to take this lock now, before releasing its device row.
    const { rows } = await holder.query("SELECT pg_try_advisory_xact_lock(hashtextextended('chat:line:' || $1, 0)) free", [w.group])
    expect(rows).toEqual([{ free: true }])
    await holder.query('DELETE FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [topic, w.agent])
    await holder.query('COMMIT')
    expect(await sending).toMatchObject({ ok: false })
    expect((await admin.query('SELECT 1 FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [topic, w.agent])).rows).toEqual([])
    expect((await admin.query('SELECT 1 FROM chat.messages WHERE via_webhook=$1', [hook])).rows).toEqual([])
    expect((await admin.query('SELECT 1 FROM chat.group_webhook_deliveries WHERE webhook_id=$1', [hook])).rows).toEqual([])
  } finally {
    await holder.end()
    await sender.end()
  }
})
