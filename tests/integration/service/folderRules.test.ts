import { createFixtureGroup } from '../../support/groupFixture'
import { evaluate } from '@marcbachmann/cel-js'
import { createHash, randomUUID } from 'node:crypto'
import type { Client as PgClient } from 'pg'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * Folder rules (20261205010000_folder_rules): a chat's own `match "<path>" { deny <operations> [if|unless <CEL>] }`
 * statements, checked by one trigger on chat.workspace_items whichever door writes the folder.
 * Each case runs in BEGIN ... ROLLBACK on a loopback database.
 */
let database: PgClient
let owner: string
let admin: string
let member: string
let agent: string
let group: string

async function asUser(id: string) {
  await database.query('SET LOCAL role TO authenticated')
  await database.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: id, role: 'authenticated' })])
}
async function asPostgres() {
  await database.query('RESET role')
}
async function asServiceRole() {
  await database.query('SET LOCAL role TO service_role')
  await database.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ role: 'service_role' })])
}
type Refusal = { message: string; hint: string; detail: Record<string, unknown> | string }
/** The refusal of a statement that must fail: its message, its HINT code and its DETAIL (parsed when it is JSON). */
async function refused(by: string | null, sql: string, values: unknown[] = []): Promise<Refusal> {
  if (by) await asUser(by)
  await database.query('SAVEPOINT expected_refusal')
  try {
    await database.query(sql, values)
  } catch (error) {
    await database.query('ROLLBACK TO SAVEPOINT expected_refusal')
    await asPostgres()
    const e = error as Error & { hint?: string; detail?: string }
    let detail: Refusal['detail'] = e.detail ?? ''
    try { detail = JSON.parse(e.detail ?? '') as Record<string, unknown> } catch { /* not JSON: as it is */ }
    return { message: e.message, hint: e.hint ?? '', detail }
  }
  await database.query('RELEASE SAVEPOINT expected_refusal')
  throw new Error(`expected a refusal, but it went through: ${sql} ${JSON.stringify(values)}`)
}
async function rows<Row = Record<string, unknown>>(by: string, sql: string, values: unknown[] = []): Promise<Row[]> {
  await asUser(by)
  const result = await database.query(sql, values)
  await asPostgres()
  return result.rows as Row[]
}
async function human(name: string): Promise<string> {
  await asPostgres()
  const id = randomUUID()
  await database.query(`INSERT INTO auth.users (id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES ($1,'authenticated','authenticated',$2,'{"provider":"email","providers":["email"]}','{}',now(),now())`,
  [id, `${id}@folder-rules.invalid`])
  await database.query(`INSERT INTO identity.users (id, type, display_name) VALUES ($1,'human',$2)
    ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name`, [id, name])
  await database.query(`INSERT INTO identity.gugu_devices (device_id,user_id,label,hostname,platform)
    VALUES ($1,$2,'folder-rules fixture','fixture','linux')`, [`dev-${id}`, id])
  return id
}
async function agentOf(ownerId: string, name: string): Promise<string> {
  await asPostgres()
  const id = randomUUID()
  await database.query(`INSERT INTO identity.users (id, type, display_name, owner_user_id, agent_public, device_id)
    VALUES ($1,'agent',$2,$3,true,$4)`, [id, name, ownerId, `dev-${ownerId}`])
  return id
}
async function newGroup(creator: string, members: Array<[string, 'admin' | 'member']>): Promise<string> {
  const id = randomUUID()
  await asUser(creator)
  await createFixtureGroup(database, [id, 'Folder rules', creator, JSON.stringify(members.map(([user_id, role]) => ({ user_id, role })))])
  await asPostgres()
  return id
}

const SET = 'SELECT chat.workspace_rules_set_as($1,$2,$3,$4) AS r'
const GET = 'SELECT chat.workspace_rules_get_as($1,$2) AS r'
type View = { chat_id: string; rules: string; revision: number; updated_at: string | null; can_edit: boolean }
async function setRules(by: string, chat: string, text: string, expected: number | null = null): Promise<View> {
  return (await rows<{ r: View }>(by, SET, [chat, by, text, expected]))[0]!.r
}
const DOCUMENT = 'SELECT id, path FROM chat.workspace_create_document_as($1,$2,$3,$4,NULL,NULL,$5)'
async function document(by: string, chat: string, name: string, folder: string | null = null, as = by): Promise<string> {
  return (await rows<{ id: string }>(by, DOCUMENT, [chat, as, name, 'text', folder]))[0]!.id
}
const MKDIR = 'SELECT id FROM chat.workspace_mkdir_as($1,$2,$3)'
async function mkdir(by: string, chat: string, path: string): Promise<string> {
  return (await rows<{ id: string }>(by, MKDIR, [chat, by, path]))[0]!.id
}
const MOVE = 'SELECT path FROM chat.workspace_move_as($1,$2,$3,$4)'
async function move(by: string, item: string, folder: string | null, name: string | null = null, as = by): Promise<string> {
  return (await rows<{ path: string }>(by, MOVE, [item, as, folder, name]))[0]!.path
}
const DELETE = 'SELECT id FROM chat.workspace_delete_as($1,$2)'
const COPY = 'SELECT path FROM chat.workspace_copy_as($1,$2,$3,$4)'
const PLACE = 'SELECT path FROM chat.file_place_as($1,$2,$3,$4,$5)'
const COMMIT = 'SELECT * FROM chat.attachment_commit($1,$2,$3,$4,$5)'
/** What the attachments function does once it has read the bytes: an upload registered for `by` (service_role). */
async function upload(by: string): Promise<string> {
  const key = `staging/${by}/${randomUUID()}`
  await asServiceRole()
  await database.query('SELECT * FROM chat.file_blob_register($1,$2,$3,$4,$5,$6,$7)',
    [by, key, createHash('sha256').update(key).digest('hex'), 1234, 'application/pdf', null, null])
  await asPostgres()
  return key
}
/** A stored file (a PDF, a picture: anything that is not a text document), put through the place door. */
async function file(by: string, chat: string, name: string, folder: string | null = null, as = by): Promise<string> {
  return (await rows<{ id: string }>(by, 'SELECT id FROM chat.file_place_as($1,$2,$3,$4,$5)', [await upload(by), chat, as, name, folder]))[0]!.id
}
async function paths(chat: string): Promise<string[]> {
  await asPostgres()
  const { rows: found } = await database.query<{ path: string }>(
    'SELECT chat.workspace_path_of(id) AS path FROM chat.workspace_items WHERE chat_id = $1 ORDER BY 1', [chat])
  return found.map((row) => row.path)
}

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('folderRules.test requires a loopback PostgreSQL database')
  }
  database = new pg.Client({ connectionString: url.href })
  await database.connect()
})
afterAll(async () => { await database?.end() })
beforeEach(async () => {
  await database.query('BEGIN')
  owner = await human('Owner')
  admin = await human('Admin')
  member = await human('Member')
  agent = await agentOf(member, 'Member agent')
  group = await newGroup(owner, [[admin, 'admin'], [member, 'member'], [agent, 'member']])
})
afterEach(async () => {
  if (!database) return
  try {
    await asPostgres()
    await database.query('SET CONSTRAINTS ALL IMMEDIATE')
  } finally {
    await database.query('ROLLBACK')
  }
})

const CONTRACTS = `# contracts are dated PDFs and are kept
match "/contracts/**" {
  deny create, rename if kind != "folder" && !name.matches(r"^[0-9]{8}-.+\\.pdf$") : "Name contracts 20261204-title.pdf"
  deny delete
}`
const NAMING = 'deny create, rename if kind != "folder" && !name.matches(r"^[0-9]{8}-.+\\.pdf$") : "Name contracts 20261204-title.pdf"'

describe('the rule language', () => {
  const compile = async (text: string) =>
    (await database.query<{ p: { blocks: Array<{ pat: string[]; statements: Array<Record<string, unknown>> }>; vars: string[] } }>(
      'SELECT chat.folder_rules_compile($1) AS p', [text])).rows[0]!.p
  const syntax = async (text: string) => {
    const refusal = await refused(null, 'SELECT chat.folder_rules_compile($1)', [text])
    expect(refusal.hint).toBe('workspace_rules_syntax')
    const detail = refusal.detail as { line: number; column: number; message: string }
    return `${detail.line}:${detail.column} ${detail.message}`
  }

  it('reads blocks, statements, conditions and messages into a program', async () => {
    const program = await compile(CONTRACTS)
    expect(program.blocks).toHaveLength(1)
    // The variables its conditions read, from the parsed tree: a name inside a string is not one.
    expect(program.vars).toEqual(['kind', 'name'])
    expect((await compile('match "/a" { deny move if actor.role == "member" || name.contains("actor.is_creator") }\nmatch "/b" { deny delete unless actor.is_creator && old.path.startsWith(path) }')).vars)
      .toEqual(['actor.is_creator', 'actor.role', 'name', 'old.path', 'path'])
    expect((await compile('match "/a" { deny delete }')).vars).toEqual([])
    expect(program.blocks[0]!.pat).toEqual(['contracts', '**'])
    expect(program.blocks[0]!.statements).toEqual([
      { ops: ['create', 'rename'], unless: false, line: 3, message: 'Name contracts 20261204-title.pdf', src: NAMING,
        cond: ['&&', ['!=', ['v', 'kind'], ['s', 'folder']], ['!', ['re', ['v', 'name'], '^[0-9]{8}-.+\\.pdf$']]] },
      { ops: ['delete'], unless: false, line: 4, message: null, cond: null, src: 'deny delete' },
    ])
    expect((await compile('match "/a" { deny move unless actor.role == "owner" }')).blocks[0]!.statements[0])
      .toMatchObject({ unless: true, cond: ['==', ['v', 'actor.role'], ['s', 'owner']] })
    // No rules at all is a program too: comments and blank text.
    expect((await compile('  # nothing yet\n')).blocks).toEqual([])
    // A path's literal names are stored as the folder stores names: trimmed, lower-cased for matching.
    expect((await compile('match "/Contracts /*/Drafts/**" { deny delete }')).blocks[0]!.pat).toEqual(['contracts', '*', 'drafts', '**'])
    // Both quote styles, escapes in ordinary strings, none in raw strings.
    expect((await compile(`match '/a' { deny create if name == "a\\"b\\\\c" || name == 'd' || name.matches(r'\\.x$') }`))
      .blocks[0]!.statements[0]!.cond).toEqual(['||', ['||', ['==', ['v', 'name'], ['s', 'a"b\\c']], ['==', ['v', 'name'], ['s', 'd']]], ['re', ['v', 'name'], '\\.x$']])
  })

  it('says where a mistake is, in words', async () => {
    expect(await syntax('deny delete')).toBe('1:1 expected a block: match "/path/**" { deny ... }')
    expect(await syntax('match "/a" {\n  allow create\n}')).toMatch(/^2:3 expected a statement: deny /)
    expect(await syntax('match "/a" { deny create')).toMatch(/^1:25 this block is not closed with }/)
    expect(await syntax('match "/a" { deny explode }')).toBe('1:19 expected an operation: create, rename, move or delete')
    expect(await syntax('match "/a" { deny write }')).toMatch(/^1:19 write \(changing content\) is not enforced yet/)
    expect(await syntax('match "a" { deny delete }')).toMatch(/^1:7 a match path starts with \//)
    expect(await syntax('match "/a/**/b" { deny delete }')).toBe('1:7 ** is the last segment of a match path')
    expect(await syntax('match "/a/*.pdf" { deny delete }')).toMatch(/^1:7 \* stands for one whole segment/)
    expect(await syntax('match "/a//b" { deny delete }')).toMatch(/^1:7 a match path has no empty segment/)
    expect(await syntax('match "/a" { deny create if nme == "x" }')).toMatch(/^1:29 nme is not a variable; there are name, path, /)
    expect(await syntax('match "/a" { deny create if actor == "x" }')).toMatch(/^1:29 actor is not a variable/)
    expect(await syntax('match "/a" { deny create if name }')).toBe('1:14 a condition is true or false; this one is a string')
    expect(await syntax('match "/a" { deny create if size == "1" }')).toBe('1:14 == compares two values of one kind, not a int and a string')
    expect(await syntax('match "/a" { deny create if name < "b" }')).toBe('1:14 < compares two numbers, not a string and a string')
    expect(await syntax('match "/a" { deny create if size in ["a"] }')).toBe('1:14 in looks for a value in a list of its kind, not a int in a list<string>')
    expect(await syntax('match "/a" { deny create if name in ["a", 1] }')).toBe('1:14 a list holds strings or numbers, not both')
    expect(await syntax('match "/a" { deny create if name in [ext] }')).toMatch(/^1:38 a list holds string or number literals/)
    expect(await syntax('match "/a" { deny create if name.lowerAscii() == "a" }')).toMatch(/^1:29 \.lowerAscii\(\) is not a method here/)
    expect(await syntax('match "/a" { deny create if size.size() > 1 }')).toBe('1:29 .size() is a method of strings, not of a int')
    expect(await syntax('match "/a" { deny create if name.matches(ext) }')).toBe('1:29 .matches() takes a regular expression written out as a string')
    expect(await syntax('match "/a" { deny create if name.startsWith() }')).toBe('1:29 .startsWith() takes one argument')
    expect(await syntax('match "/a" { deny create if (name == "a" }')).toBe('1:42 expected )')
    expect(await syntax('match "/a" { deny create if name == "a\\d" }')).toMatch(/^1:37 unknown escape \\d in a string; for a regular expression write a raw string/)
    expect(await syntax('match "/a" { deny create if name == "a }')).toBe('1:37 this string is not closed on its line')
    expect(await syntax('match "/a" { deny create if name == a ? b : c }')).toBe('1:39 unexpected character ?')
    expect(await syntax('match "/a" { deny create : 5 }')).toMatch(/^1:28 after : comes the message people see/)
  })

  it('accepts only the regular expressions PostgreSQL and RE2 read alike, and rewrites the ASCII classes', async () => {
    const regex = async (pattern: string) =>
      ((await compile(`match "/a" { deny create if name.matches(r"${pattern}") }`)).blocks[0]!.statements[0]!.cond as unknown[])[2]
    expect(await regex('^\\d{4}-\\w+\\s?[\\d_-]+$')).toBe('^[0-9]{4}-[A-Za-z0-9_]+[ \\t\\n\\r\\f\\v]?[0-9_-]+$')
    expect(await regex('\\D\\W\\S')).toBe('[^0-9][^A-Za-z0-9_][^ \\t\\n\\r\\f\\v]')
    expect(await regex('(?i)^(?:draft|final)\\.(pdf|docx)$')).toBe('(?i)^(?:draft|final)\\.(pdf|docx)$')
    expect(await regex('[]a][^]b]')).toBe('[\\]a][^\\]b]')
    const matches = async (pattern: string, name: string) => (await database.query<{ hit: boolean }>(
      `SELECT chat.folder_rules_eval(chat.folder_rules_compile($1)->'blocks'->0->'statements'->0->'cond', $2)::boolean AS hit`,
      [`match "/a" { deny create if name.matches(r"${pattern}") }`, JSON.stringify({ name })])).rows[0]!.hit
    expect(await matches('(?i)^draft', 'DRAFT 1.md')).toBe(true)
    expect(await matches('^draft', 'DRAFT 1.md')).toBe(false)
    // \\w, \\d and \\s are the ASCII sets, as in RE2, whatever the database's locale makes of other letters and digits.
    expect(await matches('^\\w+$', '合同')).toBe(false)
    expect(await matches('^\\d+$', '１２３')).toBe(false)
    expect(await matches('^\\S+$', '合同\u3000甲')).toBe(true)
    for (const [pattern, why] of [
      ['(a)\\1', /do not have \\1/], ['\\bword', /do not have \\b/], ['\\p{Han}+', /do not have \\p/], ['a\\Z', /do not have \\Z/],
      ['(?=a)b', /plain groups and \(\?:\.\.\.\) only/], ['(?<n>a)', /plain groups/], ['a(?i)b', /plain groups/],
      ['[[:alpha:]]+', /do not have \[:classes:\]/], ['[\\D]', /do not have \\D/],
      ['a{65}', /goes up to 64/], ['a{5,2}', /goes up to 64/], ['(a{40}){40}', /multiply to at most 1000/], ['a{b}', /write a literal \{ as \\\{/],
      ['*a', /cannot start with a repetition/], ['a(', /not a regular expression/], ['a\\', /cannot end with/],
      ['x'.repeat(257), /at most 256 characters/],
    ] as Array<[string, RegExp]>) {
      expect(await syntax(`match "/a" { deny create if name.matches(r"${pattern}") }`), pattern).toMatch(why)
    }
  })

  it('holds rules to their bounds when they are saved', async () => {
    const statements = (count: number) => Array.from({ length: count }, () => 'deny delete').join('\n')
    await compile(`match "/a" {\n${statements(64)}\n}`)
    expect(await syntax(`match "/a" {\n${statements(65)}\n}`)).toBe('66:1 folder rules have at most 64 statements')
    const blocks = (count: number) => Array.from({ length: count }, (_, n) => `match "/a${n}" { deny delete }`).join('\n')
    await compile(blocks(32))
    expect(await syntax(blocks(33))).toBe('1:1 folder rules have at most 32 match blocks')
    const chain = (count: number) => Array.from({ length: count }, () => 'size > 1').join(' && ')
    await compile(`match "/a" { deny create if ${chain(16)} }`) // 16 comparisons of 3 nodes + 15 joins = 63
    expect(await syntax(`match "/a" { deny create if ${chain(17)} }`)).toBe('1:14 a condition has at most 64 parts')
    await compile(`match "/a" { deny create if ${'('.repeat(15)}size > 1${')'.repeat(15)} }`)
    expect(await syntax(`match "/a" { deny create if ${'('.repeat(17)}size > 1${')'.repeat(17)} }`)).toMatch(/a condition nests at most 16 levels$/)
    expect(await syntax(`match "/a" { deny create if ${'!'.repeat(18)}(size > 1) }`)).toMatch(/a condition nests at most 16 levels$/)
    expect(await syntax(`# ${'x'.repeat(16400)}`)).toBe('1:1 folder rules are at most 16 KB of text')
    expect(await syntax(`match "/${Array.from({ length: 18 }, () => 'a').join('/')}" { deny delete }`)).toBe('1:7 a match path is at most 16 folders deep')
    expect(await syntax(`match "/a" { deny delete : "${'m'.repeat(201)}" }`)).toMatch(/a string of at most 200 characters$/)
    expect(await syntax('match "/a" { deny create if size > 1234567890123456789 }')).toBe('1:36 this number is too large')
  })

  /** A deterministic generator: the same expressions on every run. */
  function generator(seed: number) {
    let state = seed
    const next = () => (state = (state * 1664525 + 1013904223) >>> 0) / 2 ** 32
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!
    const strings = ['name', 'path', 'ext', 'kind', 'old.name', 'old.path', 'actor.id', 'actor.kind', 'actor.role'] as const
    const texts = ['"pdf"', '"a"', '""', '"/contracts/"', '"member"', '"file"', '"20261204-a.pdf"', "'合同'", '"A"'] as const
    const patterns = ['^[0-9]{8}-', '\\.pdf$', '^\\w+$', '\\d', '^[Aa]', '^(?:a|b)+$', '[^a-z]', '^.{1,5}$', '合同', '\\s'] as const
    const text = (): string => next() < 0.6 ? pick(strings) : pick(texts)
    const int = (): string => next() < 0.4 ? 'size' : next() < 0.5 ? `${text()}.size()` : String(Math.floor(next() * 40) - 5)
    const atom = (): string => {
      const roll = next()
      if (roll < 0.14) return `${text()}.matches(r"${pick(patterns)}")`
      if (roll < 0.36) return `${text()}.${pick(['startsWith', 'endsWith', 'contains'] as const)}(${text()})`
      if (roll < 0.52) return `${text()} ${pick(['==', '!='] as const)} ${text()}`
      if (roll < 0.70) return `${int()} ${pick(['==', '!=', '<', '<=', '>', '>='] as const)} ${int()}`
      if (roll < 0.82) return `${text()} in [${Array.from({ length: 1 + Math.floor(next() * 3) }, () => pick(texts)).join(', ')}]`
      if (roll < 0.90) return `${int()} in [${Array.from({ length: 1 + Math.floor(next() * 3) }, () => Math.floor(next() * 20)).join(', ')}]`
      if (roll < 0.95) return pick(['actor.is_creator', 'true', 'false'] as const)
      return `actor.is_creator ${pick(['==', '!='] as const)} ${pick(['true', 'false'] as const)}`
    }
    const condition = (depth: number): string => {
      const roll = next()
      if (depth === 0 || roll < 0.35) return atom()
      if (roll < 0.5) return `!(${condition(depth - 1)})`
      if (roll < 0.6) return `(${condition(depth - 1)})`
      return `${condition(depth - 1)} ${pick(['&&', '||'] as const)} ${condition(depth - 1)}`
    }
    return { condition, pick, next }
  }

  it('evaluates conditions as a CEL implementation does', async () => {
    const environments = [
      { name: '20261204-a.pdf', path: '/contracts/20261204-a.pdf', ext: 'pdf', kind: 'file', size: 12,
        'old.name': 'a.pdf', 'old.path': '/inbox/a.pdf', 'actor.id': 'u1', 'actor.kind': 'human', 'actor.role': 'member', 'actor.is_creator': true },
      { name: '合同 A', path: '/合同/合同 A', ext: '', kind: 'folder', size: 0,
        'old.name': '合同 A', 'old.path': '/合同/合同 A', 'actor.id': '', 'actor.kind': 'system', 'actor.role': '', 'actor.is_creator': false },
      { name: 'a', path: '/a', ext: '', kind: 'document', size: 31,
        'old.name': 'A', 'old.path': '/A', 'actor.id': 'a9', 'actor.kind': 'agent', 'actor.role': 'owner', 'actor.is_creator': false },
    ]
    // The same values as a CEL implementation takes them: nested records, integers as BigInt.
    const forCel = (env: Record<string, unknown>) => ({
      name: env.name, path: env.path, ext: env.ext, kind: env.kind, size: BigInt(env.size as number),
      old: { name: env['old.name'], path: env['old.path'] },
      actor: { id: env['actor.id'], kind: env['actor.kind'], role: env['actor.role'], is_creator: env['actor.is_creator'] },
    })
    const { condition } = generator(20261205)
    const conditions = Array.from({ length: 400 }, () => condition(3))
    const { rows: ours } = await database.query<{ n: number; e: number; value: boolean }>(
      `SELECT c.n::int, e.n::int AS e, chat.folder_rules_eval(
                chat.folder_rules_compile('match "/**" { deny create if ' || c.text || ' }')->'blocks'->0->'statements'->0->'cond',
                e.env)::boolean AS value
         FROM unnest($1::text[]) WITH ORDINALITY c(text, n) CROSS JOIN unnest($2::jsonb[]) WITH ORDINALITY e(env, n)`,
      [conditions, environments.map((env) => JSON.stringify(env))])
    expect(ours).toHaveLength(conditions.length * environments.length)
    const different = ours.flatMap(({ n, e, value }) => {
      const expected = evaluate(conditions[n - 1]!, forCel(environments[e - 1]!))
      return value === expected ? [] : [`${conditions[n - 1]} in env ${e}: ours ${value}, CEL ${String(expected)}`]
    })
    expect(different).toEqual([])
    // The corpus is not one-sided: both answers occur often.
    const truths = ours.filter((row) => row.value).length
    expect(truths).toBeGreaterThan(ours.length * 0.2)
    expect(truths).toBeLessThan(ours.length * 0.8)
  })

  it('refuses what is CEL but outside the subset, instead of reading it some other way', async () => {
    for (const outside of [
      'name + "x" == "ax"', 'size * 2 > 4', 'size > 1 ? true : false', 'name.size() > 1 && [1, 2].all(x, x > 0)', 'has(actor.role)',
      'size(name) > 1', 'name[0] == "a"', 'name == null', 'size > 1.5', '{"a": 1}.a == 1', 'name.matches(ext)', '"a" < "b"',
      'name.endsWith("a").size() > 1', 'int(name) > 1', 'name in [name]', 'timestamp("2026-01-01T00:00:00Z") < timestamp("2027-01-01T00:00:00Z")',
    ]) {
      const refusal = await refused(null, 'SELECT chat.folder_rules_compile($1)', [`match "/a" { deny create if ${outside} }`])
      expect(refusal.hint, outside).toBe('workspace_rules_syntax')
    }
  })
})

describe('reading and changing a chat\'s rules', () => {
  it('a group: owner and admins change them, every member reads them, nobody else', async () => {
    const outsider = await human('Outsider')
    expect((await rows<{ r: View }>(member, GET, [group, member]))[0]!.r).toEqual({ chat_id: group, rules: '', revision: 0, updated_at: null, can_edit: false })
    const saved = await setRules(owner, group, CONTRACTS)
    expect(saved).toMatchObject({ chat_id: group, rules: CONTRACTS, revision: 1, can_edit: true })
    expect((await setRules(admin, group, 'match "/a" { deny delete }')).revision).toBe(2)
    expect((await rows<{ r: View }>(member, GET, [group, agent]))[0]!.r).toMatchObject({ rules: 'match "/a" { deny delete }', revision: 2, can_edit: false })
    expect(await refused(member, SET, [group, member, '', null])).toMatchObject({ hint: 'workspace_rules_not_yours' })
    expect(await refused(member, SET, [group, agent, '', null])).toMatchObject({ hint: 'workspace_rules_not_yours' })
    expect(await refused(outsider, GET, [group, outsider])).toMatchObject({ hint: 'workspace_not_member' })
    expect(await refused(outsider, SET, [group, outsider, '', null])).toMatchObject({ hint: 'workspace_not_member' })
    expect((await refused(member, GET, [group, owner])).message).toMatch(/Not allowed to act as/)
    // Rules that do not parse save nothing.
    expect(await refused(owner, SET, [group, owner, 'match "/a" { deny }', null])).toMatchObject({ hint: 'workspace_rules_syntax' })
    expect((await rows<{ r: View }>(owner, GET, [group, owner]))[0]!.r.revision).toBe(2)
  })

  it('a revision that is no longer the current one saves nothing; empty text ends the rules and keeps counting', async () => {
    expect((await setRules(owner, group, CONTRACTS, 0)).revision).toBe(1)
    expect(await refused(admin, SET, [group, admin, '', 0])).toMatchObject({ hint: 'workspace_rules_conflict', detail: 1 })
    const cleared = await setRules(admin, group, '', 1)
    expect(cleared).toMatchObject({ rules: '', revision: 2 })
    await document(member, group, 'anything.txt', 'contracts')
    expect((await setRules(owner, group, CONTRACTS, 2)).revision).toBe(3)
  })

  it('a direct chat: either member changes its rules; an agent acts for itself in its chat with its owner', async () => {
    await asPostgres()
    const dm = randomUUID()
    await database.query(`INSERT INTO chat.chats (id, kind, name, creator_user_id) VALUES ($1,'dm',NULL,$2)`, [dm, member])
    await database.query(`INSERT INTO chat.chat_members (chat_id, user_id, role) VALUES ($1,$2,'member'),($1,$3,'member')`, [dm, member, agent])
    expect((await rows<{ r: View }>(member, GET, [dm, member]))[0]!.r).toMatchObject({ rules: '', revision: 0, can_edit: true })
    expect((await rows<{ r: View }>(member, SET, [dm, agent, 'match "/notes/**" { deny delete }', 0]))[0]!.r).toMatchObject({ revision: 1, can_edit: true })
    const note = await document(member, dm, 'n.md', 'notes', agent)
    expect(await refused(member, DELETE, [note, member])).toMatchObject({ hint: 'workspace_rule_denied' })
    expect((await setRules(member, dm, '', 1)).revision).toBe(2)
    await rows(member, DELETE, [note, member])
    expect(await refused(owner, SET, [dm, owner, '', null])).toMatchObject({ hint: 'workspace_not_member' })
  })

  it('a topic has its source chat\'s rules, as it has its files', async () => {
    await asPostgres()
    const topic = randomUUID()
    const anchor = randomUUID()
    await database.query('INSERT INTO chat.messages (id, chat_id, sender_user_id, content) VALUES ($1,$2,$3,$4)', [anchor, group, owner, 'About the contracts'])
    await database.query(`INSERT INTO chat.chats (id, kind, name, creator_user_id, source_chat_id, source_message_id) VALUES ($1,'topic','Topic',$2,$3,$4)`,
      [topic, owner, group, anchor])
    await database.query(`INSERT INTO chat.chat_members (chat_id, user_id, role) VALUES ($1,$2,'owner'),($1,$3,'member')`, [topic, owner, member])
    expect((await setRules(owner, topic, CONTRACTS)).chat_id).toBe(group)
    expect((await rows<{ r: View }>(member, GET, [topic, member]))[0]!.r).toMatchObject({ chat_id: group, rules: CONTRACTS, revision: 1 })
    expect(await refused(member, DOCUMENT, [topic, member, 'free.txt', 'x', 'contracts'])).toMatchObject({ hint: 'workspace_rule_denied' })
  })
})

describe('what a rule refuses', () => {
  it('says which statement refused, in the message and as JSON', async () => {
    await setRules(owner, group, CONTRACTS)
    const refusal = await refused(member, DOCUMENT, [group, member, 'draft.md', 'x', 'contracts'])
    expect(refusal.hint).toBe('workspace_rule_denied')
    expect(refusal.detail).toEqual({
      op: 'create', path: '/contracts/draft.md', match: '/contracts/**', line: 3, message: 'Name contracts 20261204-title.pdf', rule: NAMING,
    })
    expect(refusal.message).toBe(
      'A folder rule of this chat does not allow putting /contracts/draft.md there: Name contracts 20261204-title.pdf. '
      + `The rule (line 3, in match "/contracts/**"): ${NAMING}. `
      + 'Read the chat\'s folder rules to see what is allowed here. '
      + '(这个对话的文件夹规则不允许在这里放「/contracts/draft.md」:Name contracts 20261204-title.pdf。'
      + `规则第 3 行:${NAMING}。可以先看一下这个对话的文件夹规则)`)
    const kept = await file(member, group, '20261204-lease.pdf', 'contracts')
    const gone = await refused(member, DELETE, [kept, member])
    expect(gone.detail).toEqual({ op: 'delete', path: '/contracts/20261204-lease.pdf', match: '/contracts/**', line: 4, rule: 'deny delete', message: null })
    expect(gone.message).toBe(
      'A folder rule of this chat does not allow taking /contracts/20261204-lease.pdf away. The rule (line 4, in match "/contracts/**"): deny delete. '
      + 'Read the chat\'s folder rules to see what is allowed here. '
      + '(这个对话的文件夹规则不允许删除或移走「/contracts/20261204-lease.pdf」。规则第 4 行:deny delete。可以先看一下这个对话的文件夹规则)')
    // Nothing else in the folder is touched by the rules.
    await document(member, group, 'draft.md')
    await document(member, group, 'draft.md', 'elsewhere')
    expect(await paths(group)).toEqual(['contracts', 'contracts/20261204-lease.pdf', 'draft.md', 'elsewhere', 'elsewhere/draft.md'])
  })

  it('a chat without rules, and a chat whose rules were emptied, are as before', async () => {
    const free = await document(member, group, 'a.md', 'contracts')
    await setRules(owner, group, CONTRACTS)
    await setRules(owner, group, '# none')
    await move(member, free, 'contracts', 'b.md')
    await rows(member, DELETE, [free, member])
  })

  it('existing entries are left alone; a rule is met when something is done to them', async () => {
    const old = await document(member, group, 'notes.md', 'contracts')
    await setRules(owner, group, CONTRACTS)
    expect(await paths(group)).toEqual(['contracts', 'contracts/notes.md'])
    // Still not a contract's name: refused. It can stay as it is.
    expect(await refused(member, MOVE, [old, member, null, 'notes 2.md'])).toMatchObject({ detail: { op: 'rename' } })
    expect(await refused(member, DELETE, [old, member])).toMatchObject({ detail: { op: 'delete' } })
  })

  it('scopes: an exact path, * for what is directly inside, ** for everything below; names match whatever their case', async () => {
    await setRules(owner, group, `
      match "/Pinned" { deny delete, rename, move }
      match "/inbox/*" { deny create if kind == "folder" }
      match "/archive/**" { deny create }`)
    const pinned = await mkdir(owner, group, 'pinned')
    const inside = await document(member, group, 'a.md', 'pinned')
    expect(await refused(owner, DELETE, [pinned, owner])).toMatchObject({ detail: { op: 'delete', path: '/pinned', match: '/Pinned' } })
    // Under another name it is no longer "/Pinned": it leaves the scope, which is delete. Only its case can be a rename.
    expect(await refused(owner, MOVE, [pinned, owner, null, 'pinned 2'])).toMatchObject({ detail: { op: 'delete', path: '/pinned' } })
    expect(await refused(owner, MOVE, [pinned, owner, null, 'PINNED'])).toMatchObject({ detail: { op: 'rename', path: '/PINNED' } })
    expect(await refused(owner, MOVE, [pinned, owner, 'elsewhere', null])).toMatchObject({ detail: { op: 'delete' } })
    await rows(member, DELETE, [inside, member]) // "/Pinned" is the folder itself, not what is in it
    await document(member, group, 'x.md', 'inbox')
    expect(await refused(member, MKDIR, [group, member, 'inbox/sub'])).toMatchObject({ detail: { op: 'create', path: '/inbox/sub', match: '/inbox/*' } })
    await mkdir(member, group, 'elsewhere/sub')
    // Folders a path asks for on the way are made one by one, each checked: nothing of a refused path stays.
    expect(await refused(member, DOCUMENT, [group, member, 'deep.md', 'x', 'INBOX/sub/deeper'])).toMatchObject({ detail: { path: '/inbox/sub' } })
    await mkdir(owner, group, 'archive')
    expect(await refused(member, DOCUMENT, [group, member, 'a.md', 'x', 'Archive'])).toMatchObject({ detail: { match: '/archive/**' } })
    expect(await refused(member, MKDIR, [group, member, 'ARCHIVE/2026/q4'])).toMatchObject({ detail: { path: '/archive/2026' } })
    expect(await paths(group)).toEqual(['archive', 'elsewhere', 'elsewhere/sub', 'inbox', 'inbox/x.md', 'pinned'])
  })

  it('moving in is create and moving out is delete, seen from each block', async () => {
    await setRules(owner, group, CONTRACTS)
    const outside = await file(member, group, 'notes.pdf')
    const dated = await file(member, group, '20261204-a.pdf')
    // In: the naming rule applies to what arrives, whatever door it comes through.
    expect(await refused(member, MOVE, [outside, member, 'contracts', null])).toMatchObject({ detail: { op: 'create', path: '/contracts/notes.pdf' } })
    expect(await move(member, dated, 'contracts')).toBe('contracts/20261204-a.pdf')
    expect(await move(member, outside, 'contracts', '20261204-notes.pdf')).toBe('contracts/20261204-notes.pdf')
    // Out: leaving is delete, so a file cannot be moved away and then removed.
    expect(await refused(member, MOVE, [dated, member, '/', null])).toMatchObject({ detail: { op: 'delete', path: '/contracts/20261204-a.pdf', line: 4 } })
    expect(await refused(member, MOVE, [dated, member, 'trash', null])).toMatchObject({ detail: { op: 'delete' } })
    // Within: a move keeps the name; a rename is held to the naming rule.
    expect(await move(member, dated, 'contracts/2026')).toBe('contracts/2026/20261204-a.pdf')
    expect(await refused(member, MOVE, [dated, member, null, 'a.pdf'])).toMatchObject({ detail: { op: 'rename', path: '/contracts/2026/a.pdf', line: 3 } })
    expect(await move(member, dated, null, '20261205-a.pdf')).toBe('contracts/2026/20261205-a.pdf')
    expect(await move(member, dated, 'contracts', '20261206-a.pdf')).toBe('contracts/20261206-a.pdf')
    // A copy arrives where it is put.
    expect(await refused(member, COPY, [dated, member, 'copy.pdf', 'contracts'])).toMatchObject({ detail: { op: 'create', path: '/contracts/copy.pdf' } })
    expect((await rows<{ path: string }>(member, COPY, [dated, member, 'copy.pdf', 'drafts']))[0]!.path).toBe('drafts/copy.pdf')
    // A name the folder itself changes to keep it unique is checked as the name it ends up with.
    await setRules(owner, group, 'match "/contracts/**" { deny create if name.endsWith("(2).pdf") }')
    expect(await refused(member, COPY, [dated, member, '20261206-a.pdf', 'contracts'])).toMatchObject({ detail: { path: '/contracts/20261206-a (2).pdf' } })
  })

  it('.appdata at the top, where Apps keep their data, is outside every rule: entering it is leaving where the file was', async () => {
    // Rules over the whole folder: nothing loose at the top, nothing deleted, contracts dated.
    await setRules(owner, group, `match "/*" { deny create if kind != "folder" }
match "/**" { deny delete }
${CONTRACTS}`)
    // An App makes its folder and its data file, renames, moves and deletes inside it: nothing is checked.
    const data = await document(member, group, 'board.json', '.appdata/board')
    expect(await move(member, data, null, 'board.board.json')).toBe('.appdata/board/board.board.json')
    const spare = await document(member, group, 'spare.json', '.AppData/board', agent)
    expect((await rows<{ id: string }>(member, DELETE, [spare, member]))).toHaveLength(1)
    // A file brought in from a folder a rule covers leaves that folder, and is checked as such: "/**" denies delete.
    const notes = await document(member, group, 'notes.json', 'drafts')
    expect(await refused(member, MOVE, [notes, member, '.appdata/board', null])).toMatchObject({ detail: { op: 'delete', path: '/drafts/notes.json' } })
    // A folder of that name below the top is an ordinary folder.
    const nested = await document(member, group, 'y.json', 'drafts/.appdata')
    expect(await refused(member, DELETE, [nested, member])).toMatchObject({ detail: { op: 'delete', path: '/drafts/.appdata/y.json' } })
  })

  it('a folder takes what is in it along: renaming or moving it is checked for every entry below', async () => {
    await setRules(owner, group, CONTRACTS)
    const contracts = await mkdir(owner, group, 'contracts')
    await file(member, group, '20261204-a.pdf', 'contracts/2026')
    const batch = await mkdir(member, group, 'batch')
    await file(member, group, '20261204-b.pdf', 'batch/q4')
    // Renaming the ruled folder would take its contracts out of the rule: each leaves, which is delete.
    expect(await refused(owner, MOVE, [contracts, owner, null, 'old-contracts'])).toMatchObject({ detail: { op: 'delete', path: '/contracts/2026', line: 4 } })
    expect(await refused(owner, MOVE, [contracts, owner, 'attic', null])).toMatchObject({ detail: { op: 'delete' } })
    // A folder moved in brings every entry in: one that the naming rule refuses stops the whole move.
    expect(await move(member, batch, 'contracts')).toBe('contracts/batch')
    const stray = await document(member, group, 'stray.txt', 'more/deep')
    const more = (await rows<{ id: string }>(member, 'SELECT parent_id AS id FROM chat.workspace_items WHERE id = (SELECT parent_id FROM chat.workspace_items WHERE id = $1)', [stray]))[0]!.id
    expect(await refused(member, MOVE, [more, member, 'contracts', null])).toMatchObject({ detail: { op: 'create', path: '/contracts/more/deep/stray.txt', line: 3 } })
    // Deleting a folder deletes what is in it, entry by entry: one refusal and nothing is deleted.
    expect(await refused(owner, DELETE, [contracts, owner])).toMatchObject({ detail: { op: 'delete', line: 4 } })
    expect(await paths(group)).toEqual(['contracts', 'contracts/2026', 'contracts/2026/20261204-a.pdf', 'contracts/batch', 'contracts/batch/q4',
      'contracts/batch/q4/20261204-b.pdf', 'more', 'more/deep', 'more/deep/stray.txt'])
  })

  it('within a scope, entries below a moved folder are not themselves moved or renamed', async () => {
    await setRules(owner, group, 'match "/work/**" { deny move, rename if kind != "folder" }')
    const inside = await document(member, group, 'a.md', 'work/one')
    const one = (await rows<{ id: string }>(member, 'SELECT parent_id AS id FROM chat.workspace_items WHERE id = $1', [inside]))[0]!.id
    expect(await move(member, one, null, 'two')).toBe('work/two')
    expect(await move(member, one, 'work/sub')).toBe('work/sub/two')
    expect(await refused(member, MOVE, [inside, member, 'work', null])).toMatchObject({ detail: { op: 'move', path: '/work/a.md' } })
    expect(await refused(member, MOVE, [inside, member, null, 'b.md'])).toMatchObject({ detail: { op: 'rename', path: '/work/sub/two/b.md' } })
    // One call that both moves and renames is both.
    await setRules(owner, group, 'match "/work/**" { deny move }')
    expect(await refused(member, MOVE, [inside, member, 'work', 'b.md'])).toMatchObject({ detail: { op: 'move', path: '/work/b.md' } })
    await setRules(owner, group, 'match "/work/**" { deny rename }')
    expect(await refused(member, MOVE, [inside, member, 'work', 'b.md'])).toMatchObject({ detail: { op: 'rename', path: '/work/b.md' } })
  })

  it('a folder with more than 5000 entries is refused a move while rules are in force, not left unchecked', async () => {
    const big = await mkdir(member, group, 'big')
    await asPostgres()
    // Fixture rows written past the table's triggers: 5001 entries through them take minutes.
    await database.query("SET LOCAL session_replication_role = 'replica'")
    await database.query(`INSERT INTO chat.workspace_items (chat_id, parent_id, kind, filename, content_type, inline_text, created_by)
      SELECT $1, $2, 'document', 'f' || n || '.md', 'text/markdown', '', $3 FROM generate_series(1, 5001) n`, [group, big, member])
    await database.query("SET LOCAL session_replication_role = 'origin'")
    expect(await move(member, big, null, 'bigger')).toBe('bigger')
    await setRules(owner, group, 'match "/nowhere" { deny delete }')
    expect(await refused(member, MOVE, [big, member, null, 'big'])).toMatchObject({ hint: 'workspace_rule_folder_too_large' })
    await asPostgres()
    await database.query("SET LOCAL session_replication_role = 'replica'")
    await database.query('DELETE FROM chat.workspace_items WHERE parent_id = $1 AND filename = $2', [big, 'f5001.md'])
    await database.query("SET LOCAL session_replication_role = 'origin'")
    expect(await move(member, big, null, 'big')).toBe('big')
  })
})

describe('who acts', () => {
  it('rules bind the owner too; an exception is written with actor.role, actor.kind and actor.is_creator', async () => {
    await setRules(owner, group, `
      match "/board/*" { deny create, rename, move, delete unless actor.role in ["owner", "admin"] }
      match "/human/**" { deny create, delete if actor.kind == "agent" : "People only" }
      match "/mine/**" { deny delete, rename unless actor.is_creator }
      match "/frozen/**" { deny delete }`)
    expect(await refused(member, DOCUMENT, [group, member, 'a.md', 'x', 'board'])).toMatchObject({ detail: { op: 'create', match: '/board/*' } })
    const notice = await document(admin, group, 'notice.md', 'board')
    expect(await refused(member, MOVE, [notice, member, null, 'x.md'])).toMatchObject({ detail: { op: 'rename' } })
    await move(owner, notice, null, 'notice 2.md')
    // An agent acts under its own identity through its owner's session.
    expect(await refused(member, DOCUMENT, [group, agent, 'a.md', 'x', 'human'])).toMatchObject({ detail: { message: 'People only' } })
    const byPerson = await document(member, group, 'a.md', 'human')
    expect(await refused(member, DELETE, [byPerson, agent])).toMatchObject({ detail: { op: 'delete', message: 'People only' } })
    expect(await refused(member, MOVE, [byPerson, agent, '/', null])).toMatchObject({ detail: { op: 'delete' } })
    await rows(member, DELETE, [byPerson, member])
    // is_creator: the one who made it, or the owner of the agent that did.
    const byAgent = await document(member, group, 'a.md', 'mine', agent)
    expect(await refused(owner, MOVE, [byAgent, owner, null, 'b.md'])).toMatchObject({ detail: { op: 'rename', match: '/mine/**' } })
    await move(member, byAgent, null, 'b.md')
    await move(member, byAgent, null, 'c.md', agent)
    // No exception written: the owner is refused like anyone.
    const frozen = await document(owner, group, 'a.md', 'frozen')
    expect(await refused(owner, DELETE, [frozen, owner])).toMatchObject({ detail: { match: '/frozen/**' } })
  })

  it('a condition that cannot be answered refuses: a missing variable is never a silent pass', async () => {
    // What the trigger hands a condition always names the actor. Should a caller ever leave a variable out, the
    // statement refuses, whichever way it is written.
    const refusal = async (rules: string, env: Record<string, unknown>) => (await database.query<{ r: { rule: string } | null }>(
      `SELECT chat.folder_rules_refusal(chat.folder_rules_compile($1), ARRAY['a', 'x.md'], NULL, true, $2::jsonb) AS r`,
      [`match "/a/**" { ${rules} }`, JSON.stringify(env)])).rows[0]!.r
    const entry = { kind: 'document', size: 1 }
    for (const rules of ['deny delete unless actor.role == "owner"', 'deny delete if actor.role != "owner"', 'deny delete if !actor.is_creator',
      'deny delete unless actor.kind in ["human"] || size > 5']) {
      expect(await refusal(rules, entry), rules).toMatchObject({ rule: rules })
    }
    const known = { ...entry, 'actor.id': 'u', 'actor.kind': 'human', 'actor.role': 'owner', 'actor.is_creator': true }
    expect(await refusal('deny delete unless actor.role == "owner"', known)).toBeNull()
    expect(await refusal('deny delete if !actor.is_creator', known)).toBeNull()
    // Through the trigger: a rule about the actor, a write that names nobody.
    await setRules(owner, group, 'match "/kept/**" { deny delete unless actor.role == "owner" }')
    const kept = await document(member, group, 'a.md', 'kept')
    await asPostgres()
    await database.query("SELECT set_config('chat.workspace_actor', '', true), set_config('request.jwt.claims', '', true)")
    expect(await refused(null, 'DELETE FROM chat.workspace_items WHERE id = $1', [kept])).toMatchObject({ hint: 'workspace_rule_denied', detail: { op: 'delete' } })
    // A stored program that does not say which variables it reads is given all of them: the owner still passes,
    // a member is still refused. And one that wrongly says it reads none refuses everyone.
    await database.query("UPDATE chat.workspace_rules SET program = program - 'vars' WHERE chat_id = $1", [group])
    expect(await refused(member, DELETE, [kept, member])).toMatchObject({ hint: 'workspace_rule_denied' })
    await database.query("UPDATE chat.workspace_rules SET program = jsonb_set(program, '{vars}', '[]') WHERE chat_id = $1", [group])
    expect(await refused(owner, DELETE, [kept, owner])).toMatchObject({ hint: 'workspace_rule_denied' })
    await database.query("UPDATE chat.workspace_rules SET program = program - 'vars' WHERE chat_id = $1", [group])
    await rows(owner, DELETE, [kept, owner])
  })

  it('a write that names nobody is system: rules that do not look at the actor still apply, and it has no role', async () => {
    await setRules(owner, group, `
      match "/frozen/**" { deny delete }
      match "/board/**" { deny create unless actor.role in ["owner", "admin"] }
      match "/people/**" { deny create if actor.kind != "system" }`)
    const frozen = await document(member, group, 'a.md', 'frozen')
    const board = await mkdir(owner, group, 'board')
    const people = await mkdir(owner, group, 'people')
    const direct = 'INSERT INTO chat.workspace_items (chat_id, parent_id, kind, filename, content_type, inline_text) VALUES ($1,$2,\'document\',$3,\'text/markdown\',\'\')'
    await asPostgres()
    // One request is one transaction; here a second one is played in the same, so the first one's actor is cleared.
    await database.query("SELECT set_config('chat.workspace_actor', '', true), set_config('request.jwt.claims', '', true)")
    expect(await refused(null, 'DELETE FROM chat.workspace_items WHERE id = $1', [frozen])).toMatchObject({ hint: 'workspace_rule_denied' })
    expect(await refused(null, direct, [group, board, 'a.md'])).toMatchObject({ detail: { match: '/board/**' } })
    await database.query(direct, [group, people, 'a.md'])
  })

  it('deleting the chat takes its folder with it, whatever its rules say', async () => {
    await setRules(owner, group, 'match "/**" { deny delete }')
    const kept = await document(member, group, 'a.md', 'deep/er')
    expect(await refused(member, DELETE, [kept, member])).toMatchObject({ hint: 'workspace_rule_denied' })
    await asPostgres()
    await database.query('DELETE FROM chat.chats WHERE id = $1', [group])
    expect((await database.query('SELECT 1 FROM chat.workspace_items WHERE chat_id = $1', [group])).rowCount).toBe(0)
    expect((await database.query('SELECT 1 FROM chat.workspace_rules WHERE chat_id = $1', [group])).rowCount).toBe(0)
  })
})

describe('every door into the folder passes the rules', () => {
  const EVERYWHERE = 'match "/**" { deny create unless ext == "pdf" || kind == "folder" : "PDF only" }'

  it('placing an uploaded file, and an agent placing one', async () => {
    await setRules(owner, group, EVERYWHERE)
    expect(await refused(member, PLACE, [await upload(member), group, member, 'a.png', 'docs'])).toMatchObject({ detail: { path: '/docs/a.png', message: 'PDF only' } })
    expect((await rows<{ path: string }>(member, PLACE, [await upload(member), group, agent, 'a.pdf', 'docs']))[0]!.path).toBe('docs/a.pdf')
  })

  it('a file sent in a message lands in the attachments folder and is checked there', async () => {
    await setRules(owner, group, EVERYWHERE)
    const refusal = await refused(member, COMMIT, [await upload(member), randomUUID(), group, member, 'photo.png'])
    expect(refusal).toMatchObject({ hint: 'workspace_rule_denied', detail: { op: 'create', path: '/附件/photo.png' } })
    await asPostgres()
    expect((await database.query('SELECT 1 FROM chat.messages WHERE chat_id = $1', [group])).rowCount).toBe(0)
    await rows(member, COMMIT, [await upload(member), randomUUID(), group, member, 'scan.pdf'])
    // Rules written for other folders leave messages alone.
    await setRules(owner, group, CONTRACTS)
    await rows(member, COMMIT, [await upload(member), randomUUID(), group, member, 'photo.png'])
    expect(await paths(group)).toEqual(['附件', '附件/photo.png', '附件/scan.pdf'])
  })

  it('forwarding and sharing a file into another chat is checked by that chat\'s rules', async () => {
    const other = await newGroup(member, [[owner, 'member']])
    const sent = (await rows<{ id: string; file_item_id: string }>(member, COMMIT, [await upload(member), randomUUID(), group, member, 'photo.png']))[0]!
    await setRules(member, other, EVERYWHERE)
    expect(await refused(member, 'SELECT * FROM chat.attachment_forward($1,$2,$3,$4)', [sent.id, randomUUID(), other, member]))
      .toMatchObject({ hint: 'workspace_rule_denied', detail: { path: '/附件/photo.png' } })
    expect(await refused(member, 'SELECT * FROM chat.attachment_share($1,$2,$3,$4)', [sent.file_item_id, randomUUID(), other, member]))
      .toMatchObject({ hint: 'workspace_rule_denied' })
    await setRules(member, other, '')
    await rows(member, 'SELECT * FROM chat.attachment_forward($1,$2,$3,$4)', [sent.id, randomUUID(), other, member])
  })

  it('a device publishing a file it keeps: a new entry, and a new name for one', async () => {
    await setRules(owner, group, EVERYWHERE)
    const publish = "SELECT chat.file_device_publish($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,p_project=>'device-store') AS r"
    const item = randomUUID()
    const args = (name: string, expected: number | null) => [item, group, `dev-${member}`, `data/${name}`, 'ab'.repeat(32), 123, name, 'application/octet-stream', expected, null]
    expect(await refused(member, publish, args('a.bin', null))).toMatchObject({ hint: 'workspace_rule_denied', detail: { op: 'create', path: '/a.bin' } })
    await rows(member, publish, args('a.pdf', null))
    await setRules(owner, group, 'match "/**" { deny rename }')
    expect(await refused(member, publish, args('b.pdf', 1))).toMatchObject({ hint: 'workspace_rule_denied', detail: { op: 'rename', path: '/b.pdf' } })
  })

  it('the trigger is on the table for every insert, delete and change of name or place', async () => {
    await asPostgres()
    const { rows: found } = await database.query<{ definition: string; enabled: string }>(
      `SELECT pg_get_triggerdef(t.oid) AS definition, t.tgenabled AS enabled FROM pg_trigger t
        WHERE t.tgrelid = 'chat.workspace_items'::regclass AND t.tgname = 'workspace_items_rules'`)
    expect(found).toEqual([{ enabled: 'O', definition: 'CREATE TRIGGER workspace_items_rules BEFORE INSERT OR DELETE OR UPDATE OF filename, parent_id, chat_id '
      + 'ON chat.workspace_items FOR EACH ROW EXECUTE FUNCTION chat.workspace_items_rules()' }])
    // It fires after the trigger that settles an entry's stored name.
    const { rows: order } = await database.query<{ name: string }>(
      `SELECT t.tgname AS name FROM pg_trigger t WHERE t.tgrelid = 'chat.workspace_items'::regclass AND NOT t.tgisinternal
          AND t.tgname IN ('workspace_items_place', 'workspace_items_rules') ORDER BY t.tgname`)
    expect(order.map((row) => row.name)).toEqual(['workspace_items_place', 'workspace_items_rules'])
  })

  it('only the two doors for rules are open to signed-in callers; the language itself is closed', async () => {
    await asPostgres()
    const { rows: open } = await database.query<{ signature: string }>(
      `SELECT p.oid::regprocedure::text AS signature FROM pg_proc p
        WHERE (p.pronamespace = 'chat'::regnamespace AND p.proname LIKE 'folder\\_rules\\_%'
               OR p.oid IN ('chat.workspace_items_rules()'::regprocedure, 'chat.workspace_rules_get_as(text,text)'::regprocedure,
                            'chat.workspace_rules_set_as(text,text,text,integer)'::regprocedure))
          AND (has_function_privilege('authenticated', p.oid, 'EXECUTE') OR has_function_privilege('anon', p.oid, 'EXECUTE'))
        ORDER BY 1`)
    expect(open.map((row) => row.signature)).toEqual(['chat.workspace_rules_get_as(text,text)', 'chat.workspace_rules_set_as(text,text,text,integer)'])
    expect((await refused(member, 'SELECT * FROM chat.workspace_rules')).message).toMatch(/permission denied/)
  })
})
