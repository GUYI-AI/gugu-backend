import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * chat.message_search_as with p_chat_id NULL searches every chat the actor is a member of, under the same visibility
 * rule as one chat (message_visible_at with each chat's history floor), and says which chat each row is in.
 * Every case runs inside BEGIN...ROLLBACK.
 * Run: `GUGU_INTEGRATION_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:<port>/postgres pnpm exec vitest run messageSearchAllChats`
 */
interface DatabaseClient {
  connect(): Promise<void>
  end(): Promise<void>
  query<Row = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: Row[] }>
}
const { Client } = createRequire(import.meta.url)('pg') as { Client: new (config: { connectionString: string }) => DatabaseClient }
let database: DatabaseClient

async function asUser(id: string) {
  await database.query('SET LOCAL role TO authenticated')
  await database.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: id, role: 'authenticated' })])
}
async function asService() { await database.query('RESET role') }
async function human(name: string): Promise<string> {
  await asService()
  const id = randomUUID()
  await database.query(`INSERT INTO auth.users (id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES ($1,'authenticated','authenticated',$2,'{"provider":"email","providers":["email"]}','{}',now(),now())`, [id, `${id}@search-all.invalid`])
  await database.query(`INSERT INTO identity.users (id, type, display_name) VALUES ($1,'human',$2)
    ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name`, [id, name])
  return id
}
async function groupWith(owner: string, members: string[]): Promise<string> {
  await asService()
  const id = randomUUID()
  await database.query(`INSERT INTO chat.chats (id, kind, name, creator_user_id) VALUES ($1,'group','search',$2)`, [id, owner])
  for (const user of [owner, ...members]) {
    await database.query('INSERT INTO chat.chat_members (chat_id,user_id,role) VALUES ($1,$2,$3)', [id, user, user === owner ? 'owner' : 'member'])
  }
  await database.query('UPDATE chat.chat_members SET hide_history_before = NULL WHERE chat_id = $1', [id])
  return id
}
async function say(chatId: string, sender: string, content: string, opts: { at?: string; whisperTo?: string[] } = {}): Promise<string> {
  await asService()
  const id = randomUUID()
  await database.query(`INSERT INTO chat.messages (id, chat_id, sender_user_id, content, content_type, to_user_ids, created_at, is_whisper)
    VALUES ($1,$2,$3,$4,'text',$5,$6,$7)`, [id, chatId, sender, content, opts.whisperTo ?? null, opts.at ?? new Date().toISOString(), !!opts.whisperTo])
  return id
}
const search = async (actor: string, chat: string | null, query: string) => {
  await asUser(actor)
  const rows = (await database.query<{ id: string; chat_id: string }>('SELECT id, chat_id FROM chat.message_search_as($1,$2)', [chat, query])).rows
  await asService()
  return rows
}

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('messageSearchAllChats.test requires a loopback PostgreSQL database')
  }
  database = new Client({ connectionString: url.href })
  await database.connect()
})
afterAll(async () => { await database?.end() })
beforeEach(async () => { await database.query('BEGIN') })
afterEach(async () => { if (database) { try { await asService() } finally { await database.query('ROLLBACK') } } })

describe('message_search_as across the actor\'s chats', () => {
  it('finds a needle in every chat the actor is in, newest first, and says which chat', async () => {
    const ada = await human('Ada'), bob = await human('Bob'), eve = await human('Eve')
    const one = await groupWith(ada, [bob]), two = await groupWith(bob, [ada]), elsewhere = await groupWith(eve, [bob])
    const older = await say(one, bob, 'kiwi needle older', { at: '2026-10-30T00:00:00Z' })
    const newer = await say(two, bob, 'kiwi needle newer', { at: '2026-10-31T00:00:00Z' })
    await say(elsewhere, eve, 'kiwi needle not hers')
    await say(one, bob, 'nothing here')
    expect(await search(ada, null, 'kiwi needle')).toEqual([{ id: newer, chat_id: two }, { id: older, chat_id: one }])
    expect((await search(ada, one, 'kiwi needle')).map(r => r.id)).toEqual([older])
  })

  it('keeps each group exactly once when collecting a single ranked page across groups', async () => {
    const ada = await human('Ada'), bob = await human('Bob')
    const ranked = async () => {
      await asUser(ada)
      const { rows } = await database.query("SELECT id, chat_id FROM chat.message_search_as(NULL, 'orchard', p_kinds => ARRAY['relevance'])")
      await asService()
      return rows
    }
    expect(await ranked()).toEqual([])
    const expected = []
    for (let i = 0; i < 16; i++) {
      const chat_id = await groupWith(ada, [bob])
      const id = await say(chat_id, bob, i === 0 ? 'orchard' : 'orchards', { at: new Date(Date.UTC(2026, 9, 30, 0, 0, i)).toISOString() })
      expected.unshift({ id, chat_id })
    }
    // Only ranking moves the oldest (whole-word) hit ahead of the fifteen newer embedded hits.
    expect(await ranked()).toEqual([expected[15], ...expected.slice(0, 15)])
    expect(await search(ada, null, 'orchard')).toEqual(expected)
  })

  it('keeps the one visibility rule in every chat: a whisper to someone else stays hidden', async () => {
    const ada = await human('Ada'), bob = await human('Bob'), cy = await human('Cy')
    const room = await groupWith(bob, [ada, cy])
    const open = await say(room, bob, 'mango plan')
    await say(room, bob, 'mango secret', { whisperTo: [cy] })
    expect((await search(ada, null, 'mango')).map(r => r.id)).toEqual([open])
    expect((await search(cy, null, 'mango')).map(r => r.id)).toHaveLength(2)
  })

  it('matches the words anywhere in the content, through the text index: one Chinese character, part of a word, any case', async () => {
    const ada = await human('Ada'), bob = await human('Bob')
    const room = await groupWith(ada, [bob])
    const zh = await say(room, bob, '周五上线前先回滚预案', { at: '2026-10-30T00:00:01Z' })
    const en = await say(room, bob, 'deploy to Kubernetes at p95 100%', { at: '2026-10-30T00:00:02Z' })
    const wide = await say(room, bob, 'ｆｕｌｌ width ＡＢＣ', { at: '2026-10-30T00:00:03Z' })
    const mark = await say(room, bob, 'snake_case and 50% off', { at: '2026-10-30T00:00:04Z' })
    const ids = async (query: string) => (await search(ada, null, query)).map(r => r.id)
    expect(await ids('滚')).toEqual([zh])
    expect(await ids('回滚')).toEqual([zh])
    expect(await ids('上线前先回滚预案')).toEqual([zh])
    expect(await ids('滚回')).toEqual([])
    expect(await ids('ubern')).toEqual([en])
    expect(await ids('KUBERNETES')).toEqual([en])
    expect(await ids('p9')).toEqual([en])
    expect(await ids('to Kubernetes')).toEqual([en])
    expect(await ids('abc')).toEqual([wide])
    // % and _ are the characters themselves, not wildcards.
    expect(await ids('50%')).toEqual([mark])
    expect(await ids('e_c')).toEqual([mark])
    expect(await ids('e_d')).toEqual([])
    expect((await search(ada, room, '回滚')).map(r => r.id)).toEqual([zh])
    // The function reads the index, not every row: the installed body names the operator and no pattern match.
    const [{ body }] = (await database.query<{ body: string }>("SELECT prosrc AS body FROM pg_proc WHERE oid='chat.message_search_as(text,text,text,bigint,integer,text[],boolean,boolean,text[])'::regprocedure")).rows
    expect(body).toContain('OPERATOR(extensions.&@)')
    expect(body).not.toMatch(/ILIKE/i)
  })

  it('no words is every visible message, newest first; a deleted message is in neither', async () => {
    const ada = await human('Ada'), bob = await human('Bob')
    const room = await groupWith(ada, [bob])
    const first = await say(room, bob, 'pear one', { at: '2026-10-30T00:00:01Z' })
    const gone = await say(room, bob, 'pear two', { at: '2026-10-30T00:00:02Z' })
    const last = await say(room, bob, 'plum', { at: '2026-10-30T00:00:03Z' })
    await database.query('UPDATE chat.messages SET deleted_at = now() WHERE id = $1', [gone])
    expect((await search(ada, room, '')).map(r => r.id)).toEqual([last, first])
    expect((await search(ada, room, '   ')).map(r => r.id)).toEqual([last, first])
    expect((await search(ada, null, 'pear')).map(r => r.id)).toEqual([first])
  })

  it('finds, ranks and forgets the same messages with one partition as with eight', async () => {
    const ada = await human('Ada'), bob = await human('Bob'), rooms: string[] = [], ids: string[] = []
    for (let n = 0; n < 24; n++) rooms.push(await groupWith(ada, [bob]))
    for (const [n, room] of rooms.entries()) {
      ids.push(await say(room, bob, n % 3 ? `red quince ${n}` : `quincetree ${n}`, { at: new Date(Date.UTC(2026, 9, 1, n)).toISOString() }))
      await say(room, bob, 'plum', { at: new Date(Date.UTC(2026, 9, 2, n)).toISOString() })
    }
    const partitions = async () => (await database.query<{ name: string }>(`SELECT inhrelid::regclass::text AS name FROM pg_inherits
      WHERE inhparent = 'chat.message_search_docs'::regclass`)).rows.map(row => row.name)
    const ranked = async (words: string) => {
      await asUser(ada)
      const { rows } = await database.query<{ id: string }>("SELECT id FROM chat.message_search_as(NULL,$1,NULL,NULL,50,NULL,false,true,ARRAY['relevance'])", [words])
      await asService()
      return rows.map(row => row.id)
    }
    const seen = []
    await database.query('CREATE TEMP TABLE kept ON COMMIT DROP AS SELECT * FROM chat.message_search_docs')
    for (const count of [8, 1]) {
      await database.query('SAVEPOINT layout')
      for (const name of await partitions()) await database.query(`DROP TABLE ${name}`)
      for (let n = 0; n < count; n++) {
        await database.query(`CREATE TABLE chat.message_search_docs_${n} PARTITION OF chat.message_search_docs FOR VALUES WITH (modulus ${count}, remainder ${n})`)
      }
      await database.query('INSERT INTO chat.message_search_docs SELECT * FROM kept')
      expect(await partitions()).toHaveLength(count)
      const found = await ranked('quince'), one = (await search(ada, rooms[5]!, 'quince')).map(row => row.id)
      expect(new Set(found)).toEqual(new Set(ids))
      expect(one).toEqual([ids[5]])
      // Edited, retracted, deleted for everyone, erased: the triggers and the cascade write through the parent.
      await database.query('UPDATE chat.messages SET content = $2 WHERE id = $1', [ids[1], 'medlar'])
      await database.query('UPDATE chat.messages SET retracted_at = now(), deleted_at = now() WHERE id = $1', [ids[2]])
      await database.query('UPDATE chat.messages SET deleted_at = now() WHERE id = $1', [ids[3]])
      await database.query('DELETE FROM chat.messages WHERE id = $1', [ids[4]])
      const left = await ranked('quince')
      expect(new Set(left)).toEqual(new Set(ids.filter((_, n) => n < 1 || n > 4)))
      expect(await ranked('medlar')).toEqual([ids[1]])
      expect((await database.query('SELECT FROM chat.message_search_docs WHERE message_id = $1', [ids[4]])).rows).toHaveLength(0)
      seen.push({ found, one, left })
      await database.query('ROLLBACK TO SAVEPOINT layout')
    }
    expect(seen[1]).toEqual(seen[0])
  })

  it('refuses a sequence cursor across chats', async () => {
    const ada = await human('Ada')
    await asUser(ada)
    await database.query('SAVEPOINT cursor_refused')
    await expect(database.query("SELECT * FROM chat.message_search_as(NULL,'x',NULL,10)")).rejects.toThrow(/pages one chat/)
    await database.query('ROLLBACK TO SAVEPOINT cursor_refused')
  })
})

describe('the search index answers only the search (20261205220000, 20261205220100, 20261209100000)', () => {
  it('no PGroonga index on chat.messages takes the plain chat_id column as a key, so plain chat_id readers never use one', async () => {
    // A PGroonga lookup is costed at zero; keyed by the column, it was chosen for history pages, open_chat and unread
    // locators and read every message of the chat. Keyed by (chat_id || ''), only a query naming that expression uses it.
    const keyed = (await database.query<{ index: string }>(`SELECT i.indexrelid::regclass::text AS index FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_am am ON am.oid = c.relam
      JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attname = 'chat_id'
      WHERE i.indrelid = 'chat.messages'::regclass AND am.amname = 'pgroonga' AND a.attnum = ANY (i.indkey::smallint[])`)).rows
    expect(keyed).toEqual([])
    // The words are searched in chat.message_search_docs (20261209100000): no text index is left on chat.messages.
    expect((await database.query(`SELECT i.indexrelid::regclass::text AS index FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_am am ON am.oid = c.relam WHERE i.indrelid = 'chat.messages'::regclass AND am.amname = 'pgroonga'`)).rows).toEqual([])
    const index = (await database.query<{ valid: boolean; def: string; text: string; options: string[] }>(`SELECT i.indisvalid AS valid,
      pg_get_indexdef(i.indexrelid) AS def, a.attname AS text, c.reloptions AS options
      FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_attribute a ON a.attrelid = i.indexrelid AND a.attnum = 1
      WHERE i.indexrelid = to_regclass('chat.message_search_docs_words_idx')`)).rows
    expect(index).toHaveLength(1)
    expect(index[0]!.valid).toBe(true)
    // Words first: Groonga evaluates the index's conditions in column order (docs/message-search-index.md). The words
    // are what a reader reads, comments included; then the group's key and the chat's.
    expect(index[0]!.def).toMatch(/USING pgroonga \(body, \(\(group_id \|\| ''::text\)\) [\w.]+, \(\(chat_id \|\| ''::text\)\)/)
    // Each partition has its own copy, built and valid.
    expect((await database.query(`SELECT count(*)::int AS n FROM pg_inherits h JOIN pg_index i ON i.indexrelid = h.inhrelid
      WHERE h.inhparent = 'chat.message_search_docs_words_idx'::regclass AND i.indisvalid`)).rows)
      .toEqual((await database.query(`SELECT count(*)::int AS n FROM pg_inherits WHERE inhparent = 'chat.message_search_docs'::regclass`)).rows)
    // The tokenizer and normalizer are mapped by the text column's name: a name that differs leaves the defaults.
    expect(index[0]!.options.join(' ')).toContain(`"${index[0]!.text}": "TokenNgram`)
    expect(index[0]!.options.join(' ')).toContain(`"${index[0]!.text}": "NormalizerNFKC150"`)
    expect((await database.query(`SELECT to_regclass('chat.messages_search_chat_text_idx') AS old`)).rows).toEqual([{ old: null }])
  })
})
