import { createFixtureGroup } from '../../support/groupFixture'
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * Comments sent beside the words (migration *_message_annotations): a group message keeps what the person typed in
 * content and each comment in chat.messages.annotations ({ number, target, comment, promptText }). The text and the file
 * sends take p_annotations; the view and the agent inbox return it; only the send sets it. Every case runs inside
 * BEGIN…ROLLBACK.
 */
interface DatabaseClient {
  connect(): Promise<void>
  end(): Promise<void>
  query<Row = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: Row[]; rowCount: number | null }>
}
const { Client } = createRequire(import.meta.url)('pg') as {
  Client: new (config: { connectionString: string }) => DatabaseClient
}
let database: DatabaseClient
let sender: string
let reader: string
let agent: string
let group: string

const ANNOTATIONS = [
  { number: 1, target: 'docs/index.html', comment: 'Make it red', promptText: '# All comments\n\n## User Comment 1\nHTML preview\nCSS selector: "#hero"\nComment:\nMake it red' },
  { number: 2, target: 'src/a.ts', comment: 'Why?', promptText: '## User Comment 2\nCode diff\nComment:\nWhy?' },
]

async function asUser(id: string) {
  await database.query('SET LOCAL role TO authenticated')
  await database.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: id, role: 'authenticated' })])
}
async function asServiceRole() { await database.query('SET LOCAL role TO service_role') }
async function asOwner() { await database.query('RESET role') }
async function fails(sql: string, values: unknown[] = []): Promise<string> {
  await database.query('SAVEPOINT expected_failure')
  try {
    await database.query(sql, values)
  } catch (error) {
    await database.query('ROLLBACK TO SAVEPOINT expected_failure')
    const e = error as Error & { code?: string }
    return `${e.code ?? ''} ${e.message}`
  }
  await database.query('RELEASE SAVEPOINT expected_failure')
  throw new Error(`expected failure, but succeeded: ${sql}`)
}
async function human(name: string): Promise<string> {
  await asOwner()
  const id = randomUUID()
  await database.query(`INSERT INTO auth.users (id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES ($1,'authenticated','authenticated',$2,'{"provider":"email","providers":["email"]}','{}',now(),now())`,
  [id, `${id}@message-annotations.invalid`])
  await database.query(`INSERT INTO identity.users (id, type, display_name) VALUES ($1,'human',$2)
    ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name`, [id, name])
  await database.query(`INSERT INTO identity.gugu_devices (device_id,user_id,label,hostname,platform)
    VALUES ($1,$2,'message-annotations fixture','fixture','darwin')`, [`dev-${id}`, id])
  return id
}
async function agentOf(ownerId: string, name: string): Promise<string> {
  await asOwner()
  const id = randomUUID()
  await database.query(`INSERT INTO identity.users (id, type, display_name, owner_user_id, agent_public, device_id)
    VALUES ($1,'agent',$2,$3,true,$4)`, [id, name, ownerId, `dev-${ownerId}`])
  return id
}
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
async function upload(by: string): Promise<string> {
  const key = `staging/${by}/${randomUUID()}`
  await asServiceRole()
  await database.query('SELECT * FROM chat.file_blob_register($1,$2,$3,$4,$5,$6,$7)', [by, key, sha(randomUUID()), 1234, 'image/png', 640, 480])
  await asOwner()
  return key
}
const SEND = `SELECT chat.send_message_with_overlays($1,$2,$3,$4,$5,'text',NULL,NULL,false,false,NULL,NULL,NULL,NULL,NULL,$6) AS r`
/** A text send by `sender` as the group composer does; `annotations` undefined = a released client (no argument). */
async function send(id: string, content: string, annotations?: unknown, to: string[] = []) {
  await asUser(sender)
  const { rows } = annotations === undefined
    ? await database.query<{ r: { message: Record<string, unknown> } }>(
      `SELECT chat.send_message_with_overlays($1,$2,$3,$4,$5,'text',NULL,NULL,false,false) AS r`, [id, group, sender, to, content])
    : await database.query<{ r: { message: Record<string, unknown> } }>(SEND, [id, group, sender, to, content, JSON.stringify(annotations)])
  await asOwner()
  return rows[0]!.r.message
}
const COMMIT = 'SELECT * FROM chat.attachment_commit($1,$2,$3,$4,$5,$6,NULL,NULL,false,false,NULL,$7,NULL,NULL,$8,$9,$10)'
async function commit(name: string, sendGroup: { id: string; size: number } | null, opts: { caption?: string; annotations?: unknown; to?: string[] } = {}) {
  const key = await upload(sender)
  await asUser(sender)
  const { rows } = await database.query<{ id: string; content: string; annotations: unknown }>(COMMIT,
    [key, randomUUID(), group, sender, name, opts.to ?? [], opts.caption ?? null, sendGroup?.id ?? null, sendGroup?.size ?? null,
      opts.annotations === undefined ? null : JSON.stringify(opts.annotations)])
  await asOwner()
  return rows[0]!
}
async function stored(id: string) {
  return (await database.query<{ annotations: unknown; content: string }>('SELECT annotations, content FROM chat.messages WHERE id = $1', [id])).rows[0]!
}

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('messageAnnotations.test requires a loopback PostgreSQL database')
  }
  database = new Client({ connectionString: url.href })
  await database.connect()
})
afterAll(async () => { await database?.end() })
beforeEach(async () => {
  await database.query('BEGIN')
  sender = await human('Sender')
  reader = await human('Reader')
  agent = await agentOf(reader, 'Reader Agent')
  group = randomUUID()
  await asUser(sender)
  await createFixtureGroup(database, [group, 'Annotations', sender, JSON.stringify([reader, agent].map((user_id) => ({ user_id, role: 'member' })))])
  await asOwner()
})
afterEach(async () => {
  if (!database) return
  try {
    await asOwner()
    await database.query('SET CONSTRAINTS ALL IMMEDIATE')
  } finally {
    await database.query('ROLLBACK')
  }
})

describe('comments sent beside the words', () => {
  it('a text send keeps the words in content and the comments beside them; a member reads both', async () => {
    const id = randomUUID()
    const message = await send(id, 'Apply each comment', ANNOTATIONS)
    expect(message.content).toBe('Apply each comment')
    expect(message.annotations).toEqual(ANNOTATIONS)
    await asUser(reader)
    const seen = await database.query<{ content: string; annotations: unknown }>('SELECT content, annotations FROM chat.messages_view WHERE id = $1', [id])
    await asOwner()
    expect(seen.rows).toEqual([{ content: 'Apply each comment', annotations: ANNOTATIONS }])
  })

  it('a released client sends as before: no argument, no comments', async () => {
    const id = randomUUID()
    const message = await send(id, 'plain words')
    expect(message.annotations).toBeNull()
    expect((await stored(id)).annotations).toBeNull()
  })

  it('a replay is the same send only with the same comments', async () => {
    const id = randomUUID()
    const first = await send(id, 'Apply', ANNOTATIONS)
    const replay = await send(id, 'Apply', ANNOTATIONS)
    expect(replay.seq).toBe(first.seq)
    await asUser(sender)
    expect(await fails(SEND, [id, group, sender, [], 'Apply', JSON.stringify([ANNOTATIONS[0]])])).toMatch(/^23505 idempotency conflict/)
    expect(await fails(`SELECT chat.send_message_with_overlays($1,$2,$3,$4,$5,'text',NULL,NULL,false,false)`, [id, group, sender, [], 'Apply']))
      .toMatch(/^23505 idempotency conflict/)
    await asOwner()
  })

  it('the bind reaches only the named message: the next send in the same transaction has none', async () => {
    const annotated = randomUUID()
    const plain = randomUUID()
    await send(annotated, 'with comments', ANNOTATIONS)
    await send(plain, 'without')
    expect((await stored(annotated)).annotations).toEqual(ANNOTATIONS)
    expect((await stored(plain)).annotations).toBeNull()
  })

  it('a malformed list is refused; a well-formed one of the same send goes through', async () => {
    await asUser(sender)
    for (const bad of [[], [{ number: 1 }], [{ ...ANNOTATIONS[0], number: 0 }], [{ ...ANNOTATIONS[0], promptText: 2 }], ['x'], {},
      [{ ...ANNOTATIONS[1], promptText: 'x'.repeat(65536) }]]) {
      expect(await fails(SEND, [randomUUID(), group, sender, [], 'bad', JSON.stringify(bad)])).toMatch(/messages_annotations_shape/)
    }
    await asOwner()
    // Positive control.
    expect((await send(randomUUID(), 'ok', ANNOTATIONS)).annotations).toEqual(ANNOTATIONS)
  })

  it('any number of comments goes through within 64 KiB (no count limit since *_annotations_byte_limit_only)', async () => {
    const many = Array.from({ length: 300 }, (_, i) => ({ ...ANNOTATIONS[1], number: i + 1 }))
    const id = randomUUID()
    expect((await send(id, 'long review', many)).annotations).toEqual(many)
    expect((await stored(id)).annotations).toHaveLength(300)
  })

  it('only the send sets the comments: an edit keeps them, and no one updates them afterwards', async () => {
    const id = randomUUID()
    await send(id, 'Apply', ANNOTATIONS)
    await asUser(sender)
    await database.query('UPDATE chat.messages SET content = $2, edited_at = now() WHERE id = $1', [id, 'Apply, please'])
    expect(await fails('UPDATE chat.messages SET annotations = NULL WHERE id = $1', [id])).toMatch(/permission denied/)
    await asOwner()
    expect(await stored(id)).toEqual({ content: 'Apply, please', annotations: ANNOTATIONS })
  })

  it('a file send carries the comments on the captioned file only, and its replay checks them', async () => {
    const sendGroup = { id: randomUUID(), size: 2 }
    const first = await commit('shot-1.png', sendGroup)
    const last = await commit('shot-2.png', sendGroup, { caption: 'Apply each comment', annotations: ANNOTATIONS })
    expect(first.annotations).toBeNull()
    expect(last.annotations).toEqual(ANNOTATIONS)
    expect(last.content).toContain('Apply each comment')
    expect(last.content).not.toContain('CSS selector')
  })

  it('keeps a readable attachment envelope when comments provide its first caption', async () => {
    const file = await commit('shot.png', null, { annotations: ANNOTATIONS })
    await asUser(reader)
    const { rows } = await database.query('SELECT content FROM chat.message_history_as($1,$2) WHERE id=$3', [group, agent, file.id])
    expect(rows).toEqual([{ content: file.content + '\n[Caption]\ndocs/index.html\nMake it red\n\nsrc/a.ts\nWhy?' }])
  })

  it('a standalone directed comment wakes the device once and is readable by its words', async () => {
    const id = randomUUID()
    await database.query("UPDATE identity.users SET desired_status='online' WHERE id=$1", [agent])
    await send(id, '', ANNOTATIONS, [agent])
    await send(id, '', ANNOTATIONS, [agent])
    const commands = await database.query(
      "SELECT id FROM identity.gugu_device_commands WHERE type='agent.deliver' AND payload->>'message_id'=$1", [id])
    expect(commands.rows).toHaveLength(1)
    await asUser(reader)
    const history = await database.query('SELECT content FROM chat.message_history_as($1,$2) WHERE id=$3', [group, agent, id])
    const search = await database.query('SELECT content FROM chat.message_search_as($1,$2,$3) WHERE id=$4', [group, 'red', agent, id])
    expect(history.rows).toEqual([{ content: 'docs/index.html\nMake it red\n\nsrc/a.ts\nWhy?' }])
    expect(search.rows).toEqual(history.rows)
    const mentions = await database.query("SELECT content FROM chat.message_search_as($1,$2,$3,p_kinds=>ARRAY['mention']) WHERE id=$4", [group, 'red', agent, id])
    expect(mentions.rows).toEqual(history.rows)
    expect((await database.query('SELECT id FROM chat.message_search_as($1,$2,$3)', [group, 'CSS selector', agent])).rows).toEqual([])
  })

  it('finds words across a caption and its comments once, including through the reader’s stars', async () => {
    const id = randomUUID()
    await send(id, 'release notes', ANNOTATIONS, [agent])
    await asUser(reader)
    await database.query('SELECT chat.message_star_set($1,true)', [id])
    const hits = async (words: string, starred: boolean) => (await database.query(
      'SELECT id FROM chat.message_search_as($1,$2,$3,p_starred=>$4)', [group, words, agent, starred])).rows
    for (const starred of [false, true]) {
      expect(await hits('release', starred)).toEqual([{ id }])
      expect(await hits('release red', starred)).toEqual([{ id }])
    }
    await asOwner()
  })

  it('the agent inbox hands the comments to the agent with the words', async () => {
    await send(randomUUID(), 'for you', ANNOTATIONS, [agent])
    await asUser(reader)
    const rows = await database.query<{ content: string; annotations: unknown }>(
      'SELECT content, annotations FROM identity.pull_agent_inbox_v2($1,$2)', [agent, group])
    await asOwner()
    expect(rows.rows).toEqual([{ content: 'for you', annotations: ANNOTATIONS }])
  })
})
