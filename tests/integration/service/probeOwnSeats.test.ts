// chat.caller_may_probe_chat: who may ask about a conversation. The answer is the same whether the function asks about
// every member or only about the caller's own seats, so these cases pass before and after 20261225060000_probe_own_seats.
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { BEGIN_READING_REVISIONS } from '../../support/revisionTransaction'

interface QueryResult<Row> { rows: Row[] }
interface DatabaseClient {
  connect(): Promise<void>
  end(): Promise<void>
  query<Row = never>(sql: string, values?: unknown[]): Promise<QueryResult<Row>>
}

const { Client } = createRequire(import.meta.url)('pg') as {
  Client: new (config: { connectionString: string }) => DatabaseClient
}
const DATABASE_URL = (process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '').trim()

let database: DatabaseClient

beforeAll(async () => {
  if (!['127.0.0.1', 'localhost', '::1'].includes(new URL(DATABASE_URL).hostname)) {
    throw new Error('probeOwnSeats.test requires a disposable loopback database')
  }
  database = new Client({ connectionString: DATABASE_URL })
  await database.connect()
})
afterAll(async () => { await database?.end() })

const id = (n: number) => `5eed0000-aaaa-4000-8000-${String(n).padStart(12, '0')}`
const owner = id(1), member = id(2), keeper = id(3), outsider = id(4), leaver = id(5), removed = id(6), guest = id(7)
const keptAgent = id(11), otherAgent = id(12)
const group = id(21), message = id(31)

/** null: a server connection without a signed-in user. */
async function mayProbe(caller: string | null, chat: string): Promise<boolean> {
  if (caller) {
    await database.query('SET LOCAL role TO authenticated')
    await database.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: caller, role: 'authenticated' })])
  } else {
    await database.query(`SELECT set_config('request.jwt.claims', '', true)`)
  }
  const { rows } = await database.query<{ may: boolean }>('SELECT chat.caller_may_probe_chat($1) AS may', [chat])
  await database.query('RESET role')
  return rows[0]!.may
}

async function seed(): Promise<string> {
  await database.query(
    `INSERT INTO identity.users (id, type, display_name)
     VALUES ($1,'human','owner'),($2,'human','member'),($3,'human','keeper'),($4,'human','outsider'),
            ($5,'human','leaver'),($6,'human','removed'),($7,'human','guest')`,
    [owner, member, keeper, outsider, leaver, removed, guest],
  )
  await database.query(
    `INSERT INTO identity.gugu_devices (device_id, user_id, label, hostname, platform)
     VALUES ('dev-probe-own',$1,'computer','mbp','darwin'), ('dev-probe-other',$2,'computer','mbp','darwin')`,
    [keeper, outsider],
  )
  await database.query(
    `INSERT INTO identity.users (id, type, display_name, owner_user_id, device_id)
     VALUES ($1,'agent','kept agent',$2,'dev-probe-own'),($3,'agent','other agent',$4,'dev-probe-other')`,
    [keptAgent, keeper, otherAgent, outsider],
  )
  await database.query(`INSERT INTO chat.chats (id, kind, name, creator_user_id) VALUES ($1,'group','probe',$2)`, [group, owner])
  // keeper is not in the group; their agent is.
  await database.query(
    `INSERT INTO chat.chat_members (chat_id, user_id, role)
     VALUES ($1,$2,'owner'),($1,$3,'member'),($1,$4,'member'),($1,$5,'member'),($1,$6,'member')`,
    [group, owner, member, keptAgent, leaver, removed],
  )
  await database.query('DELETE FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [group, leaver])
  await database.query('UPDATE identity.users SET removed_at=now() WHERE id=$1', [removed])
  await database.query(
    `INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type) VALUES ($1,$2,$3,'topic source','text')`,
    [message, group, owner],
  )
  await database.query('SET LOCAL role TO authenticated')
  await database.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: owner, role: 'authenticated' })])
  const { rows } = await database.query<{ chat_id: string }>(
    `SELECT chat_id FROM chat.create_topic($1,$2,'probe topic',NULL,NULL)`, [group, message],
  )
  await database.query('RESET role')
  // guest has a seat in the topic only.
  await database.query(`INSERT INTO chat.chat_members (chat_id, user_id, role) VALUES ($1,$2,'member')`, [rows[0]!.chat_id, guest])
  return rows[0]!.chat_id
}

describe('chat.caller_may_probe_chat', () => {
  it('answers by the caller\'s own seats and those of their agents, in a group and in its topic', async () => {
    await database.query(BEGIN_READING_REVISIONS)
    try {
      const topic = await seed()
      const cases: Array<[string, string | null, string, boolean]> = [
        ['member', member, group, true],
        ['outsider whose own agent is elsewhere', outsider, group, false],
        ['owner of a seated agent', keeper, group, true],
        ['left the group', leaver, group, false],
        ['removed account that still has a seat', removed, group, false],
        ['seat in the topic only, asked about the group', guest, group, false],
        ['member of the source group, asked about the topic', member, topic, true],
        ['owner of an agent in the source group, asked about the topic', keeper, topic, true],
        ['seat in the topic only, asked about the topic', guest, topic, true],
        ['outsider, asked about the topic', outsider, topic, false],
        ['left the source group, asked about the topic', leaver, topic, false],
        ['member, a conversation that does not exist', member, id(99), false],
        ['no signed-in user', null, group, true],
      ]
      const answers: Array<[string, boolean]> = []
      for (const [name, caller, chat] of cases) answers.push([name, await mayProbe(caller, chat)])
      expect(answers).toEqual(cases.map(([name, , , expected]) => [name, expected]))
    } finally {
      await database.query('ROLLBACK')
    }
  })

  it('rechecks the caller and the last usable seat on a reused plan', async () => {
    await database.query(BEGIN_READING_REVISIONS)
    try {
      const topic = await seed()
      await database.query("SET LOCAL plan_cache_mode = 'force_generic_plan'")
      const check = async (caller: string, expected: boolean) => {
        expect(await mayProbe(caller, group)).toBe(expected)
        expect(await mayProbe(caller, topic)).toBe(expected)
      }
      await check(keeper, true) // Only their agent is seated.
      await check(outsider, false)
      await database.query("INSERT INTO chat.chat_members (chat_id,user_id,role) VALUES ($1,$2,'member')", [group, keeper])
      await check(keeper, true)
      // Leaving also removes the caller's agents from this group.
      await database.query('DELETE FROM chat.chat_members WHERE chat_id=$1 AND user_id=$2', [group, keeper])
      await check(keeper, false)
      await check(member, true)
    } finally {
      await database.query('ROLLBACK')
    }
  })

  it.each(['removed', 'archived'] as const)('keeps a %s agent out of probes and delegated sends', async state => {
    await database.query(BEGIN_READING_REVISIONS)
    try {
      const topic = await seed()
      const delegated = async () => {
        await database.query('SET LOCAL ROLE authenticated')
        try {
          await database.query("SELECT set_config('request.jwt.claims',$1,true)",
            [JSON.stringify({ sub: keeper, role: 'authenticated' })])
          const { rows } = await database.query<{ probe: boolean; address: boolean; send: boolean }>(
            `SELECT chat.caller_may_probe_chat($1) AS probe, chat.is_addressable_in($1,$2) AS address,
                    chat.message_insert_allowed($1,$3,ARRAY[$2]::text[]) AS send`, [group, member, keptAgent])
          return rows[0]
        } finally {
          await database.query('RESET ROLE')
        }
      }
      const writeAsAgent = async () => {
        await database.query('SAVEPOINT acting')
        try {
          await database.query('SET LOCAL ROLE authenticated')
          await database.query("SELECT set_config('request.jwt.claims',$1,true)",
            [JSON.stringify({ sub: keeper, role: 'authenticated' })])
          await database.query(`INSERT INTO chat.messages (id, chat_id, sender_user_id, content, to_user_ids)
            VALUES ($1,$2,$3,'delegated send',ARRAY[$4]::text[])`, [id(41), group, keptAgent, member])
          return 'inserted'
        } catch (error) {
          return (error as { code?: string }).code
        } finally {
          await database.query('ROLLBACK TO SAVEPOINT acting')
        }
      }
      expect(await delegated()).toEqual({ probe: true, address: true, send: true })
      expect(await writeAsAgent()).toBe('inserted')
      expect(await mayProbe(keeper, topic)).toBe(true)
      await database.query(state === 'removed'
        ? 'UPDATE identity.users SET removed_at=now() WHERE id=$1'
        : 'UPDATE identity.users SET session_archived_at=now() WHERE id=$1', [keptAgent])
      expect(await delegated()).toEqual({ probe: false, address: false, send: false })
      expect(await writeAsAgent()).toBe('42501')
      expect(await mayProbe(keeper, topic)).toBe(false)
      expect(await mayProbe(outsider, group)).toBe(false)
      expect(await mayProbe(owner, group)).toBe(true)
      // A personal seat restores the ability to ask about members, never the right to send as the inactive agent.
      await database.query('SAVEPOINT personal')
      await database.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES ($1,$2,'member')", [group, keeper])
      expect(await delegated()).toEqual({ probe: true, address: true, send: false })
      expect(await writeAsAgent()).toBe('42501')
      await database.query('ROLLBACK TO SAVEPOINT personal')
      if (state === 'archived') {
        await database.query('UPDATE identity.users SET session_archived_at=NULL WHERE id=$1', [keptAgent])
        expect(await delegated()).toEqual({ probe: true, address: true, send: true })
        expect(await writeAsAgent()).toBe('inserted')
        expect(await mayProbe(keeper, topic)).toBe(true)
      }
    } finally {
      await database.query('ROLLBACK')
    }
  })

  it('checks ownership before acting on a large room with a generic plan', async () => {
    await database.query(BEGIN_READING_REVISIONS)
    try {
      const topic = await seed()
      // outsider already owns one agent elsewhere. Their only eligible seat will be inserted last.
      await database.query(`INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id)
        SELECT gen_random_uuid()::text,'agent','Unseated ' || n,$1,'dev-probe-other'
          FROM generate_series(1,4011) n`, [outsider])
      // Populate existing seats without publishing thousands of unrelated join events.
      await database.query(`INSERT INTO identity.users(id,type,display_name)
        SELECT '11111111-aaaa-4000-8000-' || lpad(n::text,12,'0'),'human','Bystander ' || n
          FROM generate_series(1,3218) n`)
      await database.query('SET LOCAL session_replication_role=replica')
      await database.query(`INSERT INTO chat.chat_members(chat_id,user_id,role,joined_ingest_seq,joined_seq)
        SELECT $1,'11111111-aaaa-4000-8000-' || lpad(n::text,12,'0'),'member',0,0
          FROM generate_series(1,3218) n`, [group])
      await database.query('SET LOCAL session_replication_role=origin')
      await database.query("SET LOCAL plan_cache_mode='force_generic_plan'")
      await database.query("SET LOCAL track_functions='all'")
      const calls = async () => Number((await database.query<{ calls: string }>(
        "SELECT calls FROM pg_stat_xact_user_functions WHERE schemaname='chat' AND funcname='is_acting_as'",
      )).rows[0]?.calls ?? 0)
      const check = async (room: string, expected: boolean) => {
        const before = await calls()
        expect(await mayProbe(outsider, room)).toBe(expected)
        expect(await calls() - before).toBe(expected ? 1 : 0)
      }
      await check(group, false)
      // Append the historical last seat with the same fixture-only join suppression.
      await database.query('SET LOCAL session_replication_role=replica')
      await database.query(`INSERT INTO chat.chat_members(chat_id,user_id,role,joined_ingest_seq,joined_seq)
        VALUES ($1,$2,'member',0,0)`, [group, otherAgent])
      await database.query('SET LOCAL session_replication_role=origin')
      await check(group, true)
      await check(topic, true)
    } finally {
      await database.query('ROLLBACK')
    }
  })

  it('stays callable by signed-in users and not by anonymous ones', async () => {
    const { rows } = await database.query<{ authenticated: boolean; service: boolean; anon: boolean }>(
      `SELECT has_function_privilege('authenticated','chat.caller_may_probe_chat(text)','EXECUTE') AS authenticated,
              has_function_privilege('service_role','chat.caller_may_probe_chat(text)','EXECUTE') AS service,
              has_function_privilege('anon','chat.caller_may_probe_chat(text)','EXECUTE') AS anon`,
    )
    expect(rows[0]).toEqual({ authenticated: true, service: true, anon: false })
  })
})
