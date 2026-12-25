import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// One lock order for a conversation — file-transfer quota, device rows, the conversation's line, the
// chats row, the workspace rows. A message insert takes the line first (messages_a_lock_line) and then the chats row and
// the file it refers to, so any API function that locks one of those rows before the line can deadlock with a plain
// message (40P01). This reads every installed function and trigger and walks each API function's statements in source
// order, following calls and the triggers of the tables it writes:
//   ROW   = a lock or UPDATE on a row a message insert also locks once it has the line: chat.chats, chat.messages (a
//           reply marks its root), chat_private.list_heads, personal_list_calls and everyone_call_positions; and a lock or
//           write on chat.workspace_items. Inserting a new chats or messages row is not: nobody else can hold it. An INSERT
//           counts at the end of its statement, after the calls in its VALUES and after its BEFORE triggers.
//   LINE  = chat.lock_lines(, chat.workspace_item_for(…, true), or INSERT INTO chat.messages (its trigger takes the line).
// A line covers the rows after it only where it is certain to have been taken: in the same branch, or further inside it. A
// line taken in one arm of an IF or CASE, in a loop, in an exception handler, or by a trigger with a WHEN covers nothing
// after that block. A row and a line in two arms of one IF, or a row whose block leaves the function before the line, never
// meet in one run.
// A write is followed into the triggers PostgreSQL fires for it: enabled ones (tgenabled <> 'D') of its event (an
// INSERT ... ON CONFLICT DO UPDATE also the UPDATE ones), in firing order (statement BEFORE, row BEFORE, row AFTER,
// statement AFTER; by name within each). An UPDATE OF trigger is left out only when none of its columns appears as a
// word anywhere in the statement: a statement cannot set a column without naming it, so this over-approximates without
// reading where SET ends (any mention counts, in WHERE or RETURNING too; a U&"…" identifier counts as every column).
// This is a bounded inventory, not an execution model or a proof of one global order. It does not model: trigger modes
// other than disabled (replica and always are treated as enabled), TRUNCATE and INSTEAD OF triggers, foreign-key
// cascades (RI triggers are not walked), the phase of deferred constraint triggers, UPDATE OF fired through a generated
// column's dependencies, what a trigger's WHEN says, function
// bodies outside the namespaces below, order across events or row-by-row interleaving, an INSERT whose conflict
// does nothing (its AFTER INSERT row triggers do not fire; the walk takes them), which conversation a line or a row
// belongs to, a client's direct write to a table (its own INSERT of a message has a case of its own), and SQL built at run time and run with
// EXECUTE (its writes are not seen at all; the column rule says nothing about them).
// The walk is static and approximate; a hit is read by hand before it is fixed.
interface Client {
  connect(): Promise<void>
  end(): Promise<void>
  query<Row = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: Row[] }>
}
const { Client: PgClient } = createRequire(import.meta.url)('pg') as { Client: new (config: { connectionString: string }) => Client }
const url = (process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '').trim()
let db: Client
let maxIdentifierLength = 0
let updateOfColumns: Array<{ col: string; bytes: number }> = []

type Kind = 'ROW' | 'LINE'
interface Fn { bodies: string[]; api: boolean; trigger: boolean }
const fns = new Map<string, Fn>()
interface Trigger { fn: string; name: string; events: string; before: boolean; conditional: boolean; columns: string[] | null }
const triggersOf = new Map<string, Trigger[]>()
const ROWS = 'chat\\.(?:workspace_items|chats|messages)|chat_private\\.(?:list_heads|personal_list_calls|everyone_call_positions)'
const PATTERNS: Array<[string, RegExp]> = [
  // chat.workspace_item_for takes the item's line only when its last argument is true (its default is false).
  ['LINE', /\b(?:chat\.)?lock_lines\s*\(|\bchat\.workspace_item_for\s*\([^;]*?,\s*true\s*\)/gi],
  ['MSG', /insert\s+into\s+chat\.messages\b/gi],
  ['ROW', new RegExp(`(?:from|join)\\s+(?:${ROWS})\\b[^;]*?\\bfor\\s+(?:update|share|key share|no key update)\\b|update\\s+(?:${ROWS})\\b|delete\\s+from\\s+chat\\.workspace_items\\b`, 'gi')],
  ['WRITE', /(?:update|insert\s+into|delete\s+from)\s+([a-z_]+\.[a-z_]+)\b/gi],
  ['CALL', /\b((?:chat|chat_private|file_private|identity|identity_private|public|account_deletion_private)\.[a-z_0-9]+)\s*\(/gi],
]
const KEY_SHARE_ONLY = /for\s+key\s+share\b/i
/** FOR UPDATE OF names the tables it locks; `rest` is what follows the match. Without OF it locks every table read. */
function locksNoRow(match: string, rest: string): boolean {
  const of = /^\s+of\s+([a-z_]\w*(?:\s*,\s*[a-z_]\w*)*)/i.exec(rest)?.[1]?.toLowerCase().split(/\s*,\s*/)
  if (!of) return false
  const tables = [...match.toLowerCase().matchAll(new RegExp(`(?:${ROWS})(?:\\s+(?:as\\s+)?([a-z_]\\w*))?`, 'g'))]
  return !tables.some(([table, alias]) => of.includes(alias ?? '') || of.includes(table.split(/\s/)[0]!.split('.')[1]!))
}

// Whether a statement may name one of these columns: as a whole word anywhere in it, in any case, quoted or not; a U&"…"
// identifier may spell any column, and so may a column whose catalog name is not a plain identifier (it is written
// quoted, maybe with "" inside). The statement runs to the first ';' after which its single quotes are balanced. Where
// that count can be wrong it runs to the end of the body instead (later is safe: it can only take more triggers): a
// double quote (a quoted identifier may hold a ';'), a dollar quote, a comment (-- or /*) or a backslash before the ';'.
function statementOf(src: string, at: number): string {
  for (let end = src.indexOf(';', at); end >= 0; end = src.indexOf(';', end + 1)) {
    const text = src.slice(at, end)
    if (/[$\\"]|--|\/\*/.test(text)) break
    if ((text.match(/'/g) ?? []).length % 2 === 0) return text
  }
  return src.slice(at)
}
function mayName(statement: string, columns: string[]): boolean {
  if (/u&"/i.test(statement) || columns.some(c => !/^[a-z_][a-z0-9_]*$/.test(c))) return true
  const word = (c: string) => new RegExp(`(^|[^a-z0-9_$])${c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9_$])`, 'i')
  return columns.some(c => word(c).test(statement))
}

/**
 * Where a body branches. `code` is the body with its comments blanked; `at(offset)` is the path of arms around an offset,
 * outermost first, each `<block>:<arm>` (IF and CASE arms, a loop's body, an exception handler); `exits` are the
 * statements that leave the function from inside a block. A body whose blocks do not close throws.
 */
function branches(src: string): { code: string; at(offset: number): string[]; exits: Array<{ at: number; path: string[] }> } {
  interface Block { kind: 'IF' | 'CASE' | 'LOOP' | 'BEGIN' | 'HANDLER'; id: number; arm: number | null; arms: number; statement: boolean }
  const stack: Block[] = [], steps: Array<[number, string[]]> = [[0, []]], exits: Array<{ at: number; path: string[] }> = []
  let code = '', blocks = 0, closed = '', first = true // first: the next word starts a statement
  const path = () => stack.filter(b => b.arm !== null).map(b => `${b.id}:${b.arm}`)
  const open = (kind: Block['kind'], arm: number | null, statement: boolean) => { stack.push({ kind, id: ++blocks, arm, arms: 0, statement }) }
  for (const { 0: token, index } of src.matchAll(/--[^\n]*|\/\*[\s\S]*?\*\/|(\$(?:[a-z_][a-z0-9_]*)?\$)[\s\S]*?\1|'(?:[^']|'')*'|"(?:[^"]|"")*"|[a-z_][a-z0-9_$]*|<<|>>|\s+|[\s\S]/gi)) {
    const comment = token.startsWith('--') || token.startsWith('/*')
    code += comment ? token.replace(/[^\n]/g, ' ') : token
    if (comment || /^\s/.test(token)) continue
    const word = token.toUpperCase(), top = stack.at(-1), branching = top?.kind === 'IF' || top?.kind === 'CASE', rest = src.slice(index + token.length)
    // END IF, END LOOP, END CASE; after the END of a CASE expression a LOOP opens its own block.
    const closes = word === closed
    closed = ''
    if (closes) continue
    let next = word === ';' || word === '>>' || word === 'DECLARE'
    if (first && ((word === 'RETURN' && !/^\s+(query|next)\b/i.test(rest)) || (word === 'RAISE' && /^\s+(exception\b|')/i.test(rest)))) exits.push({ at: index, path: path() })
    if (word === 'IF' && first) open('IF', null, true)
    else if (word === 'CASE') open('CASE', null, first)
    else if ((word === 'THEN' || word === 'ELSE') && branching) { top!.arm = top!.arms++; next = top!.statement }
    else if ((/^ELSE?IF$/.test(word) && top?.kind === 'IF') || (word === 'WHEN' && top?.kind === 'CASE')) top!.arm = null
    else if (word === 'THEN' && top?.kind === 'HANDLER') next = true
    else if (word === 'LOOP') { open('LOOP', 0, true); next = true }
    else if (word === 'BEGIN' && first) { open('BEGIN', null, true); next = true }
    else if (word === 'EXCEPTION' && first && top?.kind === 'BEGIN') { top.kind = 'HANDLER'; top.arm = 0 }
    else if (word === 'END') {
      const block = stack.pop()
      if (!block) throw new Error('END without a block')
      if (block.statement) closed = block.kind
    }
    steps.push([index, path()])
    first = next
  }
  if (stack.length) throw new Error(`Blocks left open: ${stack.map(b => b.kind).join(', ')}`)
  return { code, exits, at: offset => steps.findLast(([from]) => from <= offset)![1] }
}

function branchesOf(fn: string, body: string): ReturnType<typeof branches> {
  try { return branches(body) } catch (error) { throw new Error(`${fn}: ${(error as Error).message}`) }
}

interface Event { kind: Kind | 'EXIT'; trail: string; path: string[] }
const within = (block: string[], path: string[]) => block.every((arm, i) => path[i] === arm)
/** Whether two places lie in different arms of one block. */
function apart(a: string[], b: string[]): boolean {
  const i = a.findIndex((arm, n) => n < b.length && arm !== b[n])
  return i >= 0 && a[i]!.replace(/:\d+$/, '') === b[i]!.replace(/:\d+$/, '')
}

// Read by hand: a call or trigger the walk would follow and the database never does. Each is dropped wherever it is
// reached, so nothing else on the way is hidden; one the walk no longer meets fails the test, so the list cannot go stale.
// chats_refuse_topic_under_archived_source is WHEN (new.kind = 'topic' AND new.status <> 'archived').
const NO_TOPIC = 'its one chats insert is of another kind than topic'
// chat_members_enroll_topic_agent_owner is AFTER INSERT OR UPDATE OF chat_id, user_id. In the UPDATEs below chat_id and
// user_id are never assignment targets (they appear in WHERE, FROM or RETURNING, which the column rule counts);
// PostgreSQL does not fire it for them.
const NO_SEAT_MOVED = 'chat_id and user_id are never assignment targets in its UPDATE of chat.chat_members'
// trg_recompute_chat_last_message_on_update is AFTER UPDATE OF deleted_at, content, created_at; these two name deleted_at
// in WHERE only.
const NOT_DELETED = 'deleted_at is not an assignment target in its UPDATE of chat.messages'
const NEVER = new Map<string, string>([
  ['chat.clear_messages_for_me⇒chat.recompute_chat_last_message_on_update', NOT_DELETED],
  ['chat.mark_thread_root⇒chat.recompute_chat_last_message_on_update', NOT_DELETED],
  ['chat.create_gugu_group⇒chat.refuse_topic_under_archived_source', NO_TOPIC],
  ['chat.get_or_create_dm⇒chat.refuse_topic_under_archived_source', NO_TOPIC],
  ['chat.request_agent_friend_contact⇒chat.refuse_topic_under_archived_source', NO_TOPIC],
  ['chat.enroll_topic_agent_owner⇒chat.enforce_group_member_limit', 'it seats an owner in a topic, and the limit returns before its lock for any kind but group'],
  ...['chat.publish_native_conversation_message', 'chat.set_agent_listen_mode_as', 'chat.undo_agent_flood_adjustment', 'chat.mark_read', 'chat.mark_stream_read',
    'chat.mark_unread', 'identity.get_agent_join_context', 'identity.mark_read_on_deliver', 'identity.archive_user']
    .map(fn => [`${fn}⇒chat.enroll_topic_agent_owner`, NO_SEAT_MOVED] as [string, string]),
])
const met = new Set<string>()

// One walk per function, reused: a function's events do not depend on who calls it. A cycle contributes nothing.
const memo = new Map<string, Event[]>()
const walking = new Set<string>()
let inlined = 0
function events(fn: string): Event[] {
  const done = memo.get(fn)
  if (done) return done
  if (walking.has(fn)) return []
  walking.add(fn)
  const bodies = fns.get(fn)?.bodies ?? [], out: Event[] = []
  // Overloads share a name and the walk cannot tell which one a call means: each is an arm of its own.
  bodies.forEach((body, n) => { out.push(...bodyEvents(fn, body).map(e => bodies.length > 1 ? { ...e, path: [`o:${n}`, ...e.path] } : e)) })
  walking.delete(fn)
  // What an earlier certain line covers, and a row under an earlier row, add nothing: the trails stay small.
  const kept: Event[] = []
  for (const event of out) {
    if (event.kind !== 'EXIT' && kept.some(e => (e.kind === 'LINE' || e.kind === event.kind) && within(e.path, event.path))) continue
    kept.push(event)
  }
  memo.set(fn, kept)
  return kept
}
function bodyEvents(fn: string, body: string): Event[] {
  const { code, at: pathAt, exits } = branchesOf(fn, body)
  const found: Array<{ at: number; path: string[]; kind: string; match?: RegExpExecArray }> = exits.filter(e => e.path.length > 0).map(e => ({ ...e, kind: 'EXIT' }))
  for (const [kind, pattern] of PATTERNS) {
    for (const match of code.matchAll(pattern)) {
      // An INSERT takes effect after its statement's expressions: place it at the statement's end.
      const end = /^insert/i.test(match[0]) ? code.indexOf(';', match.index) : -1
      found.push({ at: end > 0 ? end : match.index!, path: pathAt(match.index!), kind, match: match as RegExpExecArray })
    }
  }
  found.sort((a, b) => a.at - b.at)
  const out: Event[] = []
  const follow = (path: string[], sign: '→' | '⇒', callee: string) => {
    const step = `${fn}${sign}${callee}`
    if (NEVER.has(step)) { met.add(step); return }
    const n = ++inlined
    for (const e of events(callee)) if (e.kind !== 'EXIT') out.push({ kind: e.kind, trail: `${fn}${sign}${e.trail}`, path: [...path, ...e.path.map(arm => `${n}.${arm}`)] })
  }
  for (const { kind, match, path } of found) {
    const said = match?.[0].replace(/\s+/g, ' ').slice(0, 60) ?? ''
    if (kind === 'EXIT') out.push({ kind, trail: fn, path })
    else if (kind === 'LINE') out.push({ kind, trail: `${fn}:${said}`, path })
    else if (kind === 'MSG') out.push({ kind: 'LINE', trail: `${fn}:insert messages`, path })
    else if (kind === 'ROW') {
      if (!KEY_SHARE_ONLY.test(match![0]) && !locksNoRow(match![0], code.slice(match!.index! + match![0].length))) out.push({ kind, trail: `${fn}:${said}`, path })
    } else if (kind === 'CALL') {
      const callee = match![1]!.toLowerCase()
      if (callee !== 'chat.lock_lines' && callee !== 'chat.workspace_item_for' && fns.has(callee)) follow(path, '→', callee)
    } else if (kind === 'WRITE') {
      const table = match![1]!.toLowerCase(), statement = statementOf(code, match!.index!)
      const verb = match![0].trim().slice(0, 1).toUpperCase()
      const fires = new Set(verb === 'I' && /\bon\s+conflict\b[\s\S]*?\bdo\s+update\b/i.test(statement) ? ['I', 'U'] : [verb])
      // The inserted row exists after the BEFORE triggers and before the AFTER ones.
      let row: Event | null = verb === 'I' && table === 'chat.workspace_items' ? { kind: 'ROW', trail: `${fn}:${said}`, path } : null
      for (const trigger of triggersOf.get(table) ?? []) {
        if (row && !trigger.before) { out.push(row); row = null }
        // An INSERT or DELETE trigger fires on its event; an UPDATE OF one only if the statement may name its columns.
        const plain = [...fires].some(e => e !== 'U' && trigger.events.includes(e))
        const update = fires.has('U') && trigger.events.includes('U') && (!trigger.columns || mayName(statement, trigger.columns))
        if (!plain && !update) continue
        const uncertain = trigger.conditional || (!plain && trigger.columns !== null)
        follow(uncertain ? [...path, `t${++inlined}:0`] : path, '⇒', trigger.fn)
      }
      if (row) out.push(row)
    }
  }
  return out
}
/** A row this function can lock without the line, and the line the same run can still ask for after it. */
function rowBeforeLine(fn: string): { row: Event; line: Event } | null {
  const all = events(fn)
  for (const [i, row] of all.entries()) {
    if (row.kind !== 'ROW') continue
    for (const [j, line] of all.entries()) {
      if (j <= i || line.kind !== 'LINE' || apart(row.path, line.path)) continue
      if (all.slice(i, j).some(e => e.kind === 'EXIT' && within(e.path, row.path) && !within(e.path, line.path))) continue
      return { row, line }
    }
  }
  return null
}

beforeAll(async () => {
  db = new PgClient({ connectionString: url })
  await db.connect()
  const { rows } = await db.query<{ fn: string; bodies: string[]; api: boolean; trigger: boolean }>(`
    SELECT n.nspname||'.'||p.proname AS fn, array_agg(p.prosrc ORDER BY p.oid) AS bodies,
      bool_or(has_function_privilege('authenticated',p.oid,'EXECUTE') OR has_function_privilege('service_role',p.oid,'EXECUTE')
              OR has_function_privilege('anon',p.oid,'EXECUTE')) AS api,
      bool_or(p.prorettype='trigger'::regtype) AS trigger
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname IN ('chat','chat_private','file_private','identity','identity_private','public','account_deletion_private')
    GROUP BY 1 ORDER BY 1`)
  for (const row of rows) fns.set(row.fn, { bodies: row.bodies, api: row.api, trigger: row.trigger })
  // Firing order: statement BEFORE, row BEFORE, row AFTER, statement AFTER; by name (C order) within each.
  const { rows: triggers } = await db.query<Trigger & { tbl: string }>(`
    SELECT c.relnamespace::regnamespace||'.'||c.relname AS tbl, pn.nspname||'.'||pp.proname AS fn, t.tgname AS name,
      CASE WHEN t.tgtype & 4 <> 0 THEN 'I' ELSE '' END || CASE WHEN t.tgtype & 8 <> 0 THEN 'D' ELSE '' END
        || CASE WHEN t.tgtype & 16 <> 0 THEN 'U' ELSE '' END AS events,
      t.tgtype & 2 <> 0 AS before, t.tgqual IS NOT NULL AS conditional,
      (SELECT array_agg(a.attname::text ORDER BY a.attnum) FROM unnest(t.tgattr) k JOIN pg_attribute a ON a.attrelid=t.tgrelid AND a.attnum=k) AS columns
    FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_proc pp ON pp.oid=t.tgfoid JOIN pg_namespace pn ON pn.oid=pp.pronamespace
    WHERE NOT t.tgisinternal AND t.tgtype & 64 = 0 AND t.tgenabled <> 'D'
    ORDER BY tbl, CASE WHEN t.tgtype & 2 <> 0 THEN (CASE WHEN t.tgtype & 1 <> 0 THEN 1 ELSE 0 END)
                       ELSE (CASE WHEN t.tgtype & 1 <> 0 THEN 2 ELSE 3 END) END, t.tgname COLLATE "C"`)
  for (const { tbl, ...trigger } of triggers) triggersOf.set(tbl, [...(triggersOf.get(tbl) ?? []), trigger])
  maxIdentifierLength = Number((await db.query<{ n: number }>("SELECT current_setting('max_identifier_length')::int AS n")).rows[0]!.n)
  // Every UPDATE OF trigger, disabled and INSTEAD OF ones included: the length rule below holds for all of them.
  updateOfColumns = (await db.query<{ col: string; bytes: number }>(`
    SELECT c.relnamespace::regnamespace||'.'||c.relname||' '||t.tgname||' '||a.attname AS col, octet_length(a.attname::text) AS bytes
    FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid CROSS JOIN unnest(t.tgattr) k
    JOIN pg_attribute a ON a.attrelid=t.tgrelid AND a.attnum=k
    WHERE NOT t.tgisinternal AND t.tgtype & 16 <> 0`)).rows
})
afterAll(async () => { await db.end() })

describe('#2284 lock order inventory', () => {
  it('takes an UPDATE OF trigger whenever the statement may name its column', () => {
    const named = (sql: string) => mayName(statementOf(sql + ';', 0), ['watched'])
    // The statements three review rounds used against SET-list parsing: each names the column, so the trigger counts.
    expect(named("UPDATE t SET note = 'x where y', watched = 1 WHERE id = 1")).toBe(true)
    expect(named('UPDATE t SET ("Watched", other) = (1, 2) WHERE id = 1')).toBe(true)
    expect(named("UPDATE t SET note = 'a\\', watched = E'b' WHERE id = 1")).toBe(true)
    expect(named('UPDATE t SET note = $é$ where $é$, watched = 1')).toBe(true)
    // IS [NOT] DISTINCT FROM holds a FROM that is no clause of the UPDATE.
    expect(named('UPDATE t SET note = CASE WHEN a IS DISTINCT FROM b THEN 1 END, watched = 2 WHERE id = 1')).toBe(true)
    expect(named('UPDATE t SET note = (a IS NOT DISTINCT FROM b), watched = 2 WHERE id = 1')).toBe(true)
    // A ';' inside a string or a comment, or after an escaped quote, does not end the statement early.
    expect(named("UPDATE t SET note = 'a; b', watched = 1 WHERE id = 1")).toBe(true)
    expect(named('UPDATE t SET note = 1, -- a; b\n watched = 2 WHERE id = 1')).toBe(true)
    expect(named('UPDATE t SET note = 1, /* ; */ watched = 2 WHERE id = 1')).toBe(true)
    expect(named("UPDATE t SET note = E'a\\';', watched = 2 WHERE id = 1")).toBe(true)
    // A '"' in a string, then a quoted identifier holding ';': the single quotes balance there, so a '"' ends nothing.
    expect(named(`UPDATE t SET note = 'x"y', "odd;name" = 1, watched = 2 WHERE id = 1`)).toBe(true)
    // A column whose catalog name is not a plain identifier is taken whatever the statement says.
    expect(mayName('UPDATE t SET "a+b" = 1', ['a+b'])).toBe(true)
    expect(mayName('UPDATE t SET "say ""hi""" = 1', ['say "hi"'])).toBe(true)
    expect(mayName('UPDATE t SET note = 1', ['a+b'])).toBe(true)
    // A U&"…" identifier may spell any column.
    expect(named('UPDATE t SET U&"w\\0061tched" = 1')).toBe(true)
    // Named only outside SET still counts (the over-approximation).
    expect(named('UPDATE t SET note = 1 WHERE watched')).toBe(true)
    // Not named at all, or only as part of a longer word: the trigger cannot fire.
    expect(named('UPDATE t SET note = 1, watched_at = now() WHERE id = 1')).toBe(false)
  })

  it('every UPDATE OF trigger column is shorter than the identifier limit', () => {
    // PostgreSQL truncates a longer identifier to max_identifier_length bytes, so a statement could set a column of
    // exactly that length under a longer spelling, and the column rule (a match by name) would not see it.
    expect(maxIdentifierLength).toBeGreaterThan(0)
    expect(updateOfColumns.length).toBeGreaterThan(0)
    const long = updateOfColumns.filter(c => Number(c.bytes) >= maxIdentifierLength).map(c => c.col)
    expect(long, `UPDATE OF columns as long as max_identifier_length (${maxIdentifierLength}) may be set under a longer, truncated spelling`).toEqual([])
  })

  it('a line counts only where it is certain to have been taken', () => {
    const LOCK = 'PERFORM chat.lock_lines(ARRAY[c]);', ROW = 'PERFORM 1 FROM chat.chats FOR UPDATE;', HEAD = 'PERFORM 1 FROM chat_private.list_heads FOR UPDATE;'
    const found = (body: string, name = 'sample.of_the_walk') => {
      fns.set(name, { bodies: [`DECLARE x text; BEGIN ${body} END;`], api: true, trigger: false })
      try { return rowBeforeLine(name) !== null } finally { fns.delete(name); memo.delete(name) }
    }
    expect(found(`${LOCK} ${ROW} ${LOCK}`)).toBe(false)
    expect(found(`${ROW} ${LOCK}`)).toBe(true)
    expect(found(`${HEAD} ${LOCK}`)).toBe(true)
    expect(found(`${ROW}`)).toBe(false)
    // Taken in a branch, a loop, a CASE arm or a handler, it may not have been taken at all.
    expect(found(`IF a THEN ${LOCK} END IF; ${ROW} ${LOCK}`)).toBe(true)
    expect(found(`FOREACH x IN ARRAY y LOOP ${LOCK} END LOOP; ${ROW} ${LOCK}`)).toBe(true)
    expect(found(`CASE a WHEN 1 THEN ${LOCK} ELSE NULL; END CASE; ${ROW} ${LOCK}`)).toBe(true)
    expect(found(`BEGIN a := 1; EXCEPTION WHEN others THEN ${LOCK} END; ${ROW} ${LOCK}`)).toBe(true)
    // It covers what lies further inside its own branch; a CASE expression or a comment opens and takes nothing.
    expect(found(`IF a THEN ${LOCK} IF b THEN ${ROW} END IF; ${LOCK} END IF;`)).toBe(false)
    expect(found(`${LOCK} a := CASE WHEN b THEN 1 ELSE 2 END; ${ROW} ${LOCK}`)).toBe(false)
    expect(found(`-- ${LOCK}\n ${ROW} ${LOCK}`)).toBe(true)
    expect(found(`FOREACH x IN ARRAY CASE WHEN b THEN c ELSE d END LOOP ${LOCK} END LOOP; ${ROW} ${LOCK}`)).toBe(true)
    // FOR UPDATE OF locks the tables it names.
    expect(found(`PERFORM 1 FROM chat.chats c JOIN chat.chat_members m ON m.chat_id = c.id FOR UPDATE OF m; ${LOCK}`)).toBe(false)
    expect(found(`PERFORM 1 FROM chat.chats c JOIN chat.chat_members m ON m.chat_id = c.id FOR UPDATE OF m, c; ${LOCK}`)).toBe(true)
    // An UPDATE of the conversation row asks for the line itself, in its triggers.
    expect(found('UPDATE chat.chats SET name = 1;')).toBe(true)
    expect(found(`${LOCK} UPDATE chat.chats SET name = 1;`)).toBe(false)
    // Two arms of one IF never both run, and a row whose branch returns never meets the line after it.
    expect(found(`IF a THEN ${ROW} ELSE ${LOCK} END IF;`)).toBe(false)
    expect(found(`IF a THEN ${ROW} RETURN; END IF; ${LOCK}`)).toBe(false)
    expect(found(`IF a THEN ${ROW} RETURN QUERY SELECT 1; END IF; ${LOCK}`)).toBe(true)
  })

  it("a client's own message insert asks for the line first, and its checks on system notices lock nothing", () => {
    // A direct write is no function: its insert triggers, in firing order, stand for one.
    const fired = (triggersOf.get('chat.messages') ?? []).filter(t => t.events.includes('I'))
    const checks = ['chat.messages_take_annotations', 'chat_private.guard_human_dm_message']
    expect(fired.map(t => t.fn)).toEqual(expect.arrayContaining(checks))
    for (const check of checks) expect(events(check).filter(e => e.kind !== 'EXIT').map(e => e.trail)).toEqual([])
    const insert = (triggers: Trigger[]) => {
      const name = 'sample.client_insert'
      fns.set(name, { bodies: [`BEGIN ${triggers.map(t => t.conditional ? `IF a THEN PERFORM ${t.fn}(); END IF;` : `PERFORM ${t.fn}();`).join(' ')} END;`], api: true, trigger: false })
      try { return { first: events(name)[0], found: rowBeforeLine(name) } } finally { fns.delete(name); memo.delete(name) }
    }
    const { first, found } = insert(fired)
    expect(first?.kind).toBe('LINE')
    expect(found).toBeNull()
    // Without the trigger that takes the line, the same walk finds the reversed order.
    expect(insert(fired.filter(t => t.fn !== 'chat.lock_message_line')).found).not.toBeNull()
  })

  it('no API function locks a row a message insert locks before the conversation line', () => {
    expect(fns.size).toBeGreaterThan(500)
    const rowFirst: string[] = []
    for (const [name, fn] of [...fns].sort(([a], [b]) => a.localeCompare(b))) {
      if (!fn.api || fn.trigger) continue
      const found = rowBeforeLine(name)
      if (found) rowFirst.push(`${name}\n  row : ${found.row.trail}\n  line: ${found.line.trail}`)
    }
    console.info(`row before line: ${rowFirst.length}\n${rowFirst.join('\n')}`)
    expect(rowFirst).toEqual([])
    expect([...NEVER.keys()].filter(step => !met.has(step))).toEqual([])
  })
})
