import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// One lock order for a conversation — file-transfer quota, device rows, the conversation's line, the
// chats row, the workspace rows. A message insert takes the line first (messages_a_lock_line) and then the chats row and
// the file it refers to, so any API function that locks one of those rows before the line can deadlock with a plain
// message (40P01). This reads every installed function and trigger and walks each API function's statements in source
// order, following calls and the triggers of the tables it writes:
//   ROW   = a lock or write on chat.workspace_items, or a lock or UPDATE on chat.chats (inserting a new chats row is not:
//           nobody else can hold it). An INSERT counts at the end of its statement, after the calls in its VALUES.
//   LINE  = chat.lock_lines(, or INSERT INTO chat.messages (its trigger takes the line).
// A write is followed into the triggers PostgreSQL fires for it: enabled ones (tgenabled <> 'D') of its event (an
// INSERT ... ON CONFLICT DO UPDATE also the UPDATE ones), in firing order (statement BEFORE, row BEFORE, row AFTER,
// statement AFTER; by name within each). An UPDATE OF trigger is left out only when none of its columns appears as a
// word anywhere in the statement: a statement cannot set a column without naming it, so this over-approximates without
// reading where SET ends (any mention counts, in WHERE or RETURNING too; a U&"…" identifier counts as every column).
// This is a bounded inventory, not an execution model or a proof of one global order. It does not model: trigger modes
// other than disabled (replica and always are treated as enabled), TRUNCATE and INSTEAD OF triggers, foreign-key
// cascades (RI triggers are not walked), the phase of deferred constraint triggers, UPDATE OF fired through a generated
// column's dependencies, trigger WHEN conditions, function bodies outside the namespaces below (such as
// support_agent.revoke_changed_authority), order across events or row-by-row interleaving, an INSERT whose conflict
// does nothing (its AFTER INSERT row triggers do not fire; the walk takes them), and SQL built at run time and run with
// EXECUTE (its writes are not seen at all; the column rule says nothing about them).
// The walk is static and approximate (branches are all taken, in text order); a hit is read by hand before it is fixed.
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
interface Fn { src: string; api: boolean; trigger: boolean }
const fns = new Map<string, Fn>()
interface Trigger { fn: string; name: string; events: string; columns: string[] | null }
const triggersOf = new Map<string, Trigger[]>()
const PATTERNS: Array<[string, RegExp]> = [
  ['LINE', /\b(?:chat\.)?lock_lines\s*\(/gi],
  ['MSG', /insert\s+into\s+chat\.messages\b/gi],
  ['ROW', /from\s+chat\.(?:workspace_items|chats)\b[^;]*?\bfor\s+(?:update|share|key share|no key update)\b|update\s+chat\.(?:workspace_items|chats)\b|insert\s+into\s+chat\.workspace_items\b|delete\s+from\s+chat\.workspace_items\b/gi],
  ['WRITE', /(?:update|insert\s+into|delete\s+from)\s+([a-z_]+\.[a-z_]+)\b/gi],
  ['CALL', /\b((?:chat|chat_private|file_private|identity|identity_private|public|account_deletion_private)\.[a-z_0-9]+)\s*\(/gi],
]
const KEY_SHARE_ONLY = /for\s+key\s+share\b/i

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

// One walk per function, reused: a function's events do not depend on who calls it. A cycle contributes nothing.
const memo = new Map<string, Array<[Kind, string]>>()
const walking = new Set<string>()
function events(fn: string): Array<[Kind, string]> {
  const done = memo.get(fn)
  if (done) return done
  if (walking.has(fn)) return []
  walking.add(fn)
  const src = fns.get(fn)?.src ?? ''
  const found: Array<{ at: number; kind: string; match: RegExpExecArray }> = []
  for (const [kind, pattern] of PATTERNS) {
    for (const match of src.matchAll(pattern)) {
      // An INSERT takes effect after its statement's expressions: place it at the statement's end.
      const insert = /^insert/i.test(match[0])
      const end = insert ? src.indexOf(';', match.index) : -1
      found.push({ at: insert && end > 0 ? end : match.index!, kind, match: match as RegExpExecArray })
    }
  }
  found.sort((a, b) => a.at - b.at)
  const out: Array<[Kind, string]> = []
  for (const { kind, match } of found) {
    if (kind === 'CALL') {
      const callee = match[1]!.toLowerCase()
      if (callee === 'chat.lock_lines' || !fns.has(callee)) continue
      out.push(...events(callee).map(([k, w]) => [k, `${fn}→${w}`] as [Kind, string]))
    } else if (kind === 'MSG') out.push(['LINE', `${fn}:insert messages`])
    else if (kind === 'LINE') out.push(['LINE', `${fn}:lock_lines`])
    else if (kind === 'ROW') {
      if (!KEY_SHARE_ONLY.test(match[0])) out.push(['ROW', `${fn}:${match[0].replace(/\s+/g, ' ').slice(0, 60)}`])
    } else if (kind === 'WRITE') {
      const statement = statementOf(src, match.index!)
      const verb = match[0].trim().slice(0, 1).toUpperCase()
      const fires = new Set(verb === 'I' && /\bon\s+conflict\b[\s\S]*?\bdo\s+update\b/i.test(statement) ? ['I', 'U'] : [verb])
      for (const trigger of triggersOf.get(match[1]!.toLowerCase()) ?? []) {
        // An INSERT or DELETE trigger fires on its event; an UPDATE OF one only if the statement may name its columns.
        const plain = [...fires].some(e => e !== 'U' && trigger.events.includes(e))
        const update = fires.has('U') && trigger.events.includes('U') && (!trigger.columns || mayName(statement, trigger.columns))
        if (!plain && !update) continue
        out.push(...events(trigger.fn).map(([k, w]) => [k, `${fn}⇒${w}`] as [Kind, string]))
      }
    }
  }
  walking.delete(fn)
  // Keep the first occurrence of each kind and every LINE/ROW boundary: enough to order them, and the trails stay small.
  const kept: Array<[Kind, string]> = []
  for (const event of out) if (kept.length === 0 || kept.at(-1)![0] !== event[0]) kept.push(event)
  memo.set(fn, kept)
  return kept
}

beforeAll(async () => {
  db = new PgClient({ connectionString: url })
  await db.connect()
  const { rows } = await db.query<{ fn: string; src: string; api: boolean; trigger: boolean }>(`
    SELECT n.nspname||'.'||p.proname AS fn, string_agg(p.prosrc, E'\\n' ORDER BY p.oid) AS src,
      bool_or(has_function_privilege('authenticated',p.oid,'EXECUTE') OR has_function_privilege('service_role',p.oid,'EXECUTE')
              OR has_function_privilege('anon',p.oid,'EXECUTE')) AS api,
      bool_or(p.prorettype='trigger'::regtype) AS trigger
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname IN ('chat','chat_private','file_private','identity','identity_private','public','account_deletion_private')
    GROUP BY 1 ORDER BY 1`)
  for (const row of rows) fns.set(row.fn, { src: row.src, api: row.api, trigger: row.trigger })
  // Firing order: statement BEFORE, row BEFORE, row AFTER, statement AFTER; by name (C order) within each.
  const { rows: triggers } = await db.query<{ tbl: string; fn: string; name: string; events: string; columns: string[] | null }>(`
    SELECT c.relnamespace::regnamespace||'.'||c.relname AS tbl, pn.nspname||'.'||pp.proname AS fn, t.tgname AS name,
      CASE WHEN t.tgtype & 4 <> 0 THEN 'I' ELSE '' END || CASE WHEN t.tgtype & 8 <> 0 THEN 'D' ELSE '' END
        || CASE WHEN t.tgtype & 16 <> 0 THEN 'U' ELSE '' END AS events,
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

// Read by hand: the walk takes every branch, and these take their earlier row lock only on a path that returns before
// any line. Each is held to the source of that row lock: another row-first trail in the same function is still reported.
// An entry the walk no longer reports fails the test, so the list cannot go stale.
// The walk does not read a trigger's WHEN condition. chat.refuse_topic_under_archived_source locks a topic's source group
// FOR NO KEY UPDATE, and only for a topic: its trigger is BEFORE INSERT OR UPDATE OF status, source_chat_id ON chat.chats
// WHEN (new.kind = 'topic' AND new.status <> 'archived'). The four entries that name it insert a chats row of kind
// 'group' only, so it never fires for them.
const TOPIC_ONLY = 'chats_refuse_topic_under_archived_source fires only for kind topic'
// chat_members_enroll_topic_agent_owner is AFTER INSERT OR UPDATE OF chat_id, user_id. In the UPDATEs below chat_id and
// user_id are never assignment targets (they appear in WHERE, FROM or RETURNING, which the column rule counts);
// PostgreSQL does not fire it for them.
// Where it does fire, it seats an owner in a topic, and chat.enforce_group_member_limit returns before its lock for any
// kind but group.
const ENROLL_WHERE_ONLY = 'enroll_topic_agent_owner does not fire: chat_id and user_id are never assignment targets in this UPDATE'
const ENROLL = '⇒chat.enroll_topic_agent_owner⇒chat.enforce_group_member_limit:'
const BRANCH_ONLY = new Map<string, { row: string; why: string }>([
  ['identity.official_help_join', { row: 'official_help_info', why: 'official_help_info (FOR SHARE on the help group) runs before the line only in the config_changed branch, which returns' }],
  ['chat.create_gugu_group', { row: '⇒chat.refuse_topic_under_archived_source:', why: `${TOPIC_ONLY}; its one chats insert is VALUES (p_chat_id, 'group', …)` }],
  ['chat.request_agent_friend_contact', { row: '⇒chat.refuse_topic_under_archived_source:', why: `${TOPIC_ONLY}; its one chats insert is VALUES (v_chat_id, 'group', …)` }],
  ['identity.accept_friend_request_by_id', { row: '⇒chat.refuse_topic_under_archived_source:', why: `${TOPIC_ONLY}; its chats row comes from chat.get_or_create_agent_social_group, VALUES (v_chat_id, 'group', …)` }],
  ['identity.finalize_agent_team', { row: '⇒chat.refuse_topic_under_archived_source:', why: `${TOPIC_ONLY}; its chats row comes from chat.create_gugu_group, VALUES (p_chat_id, 'group', …)` }],
  ['chat.publish_native_conversation_message', { row: ENROLL, why: `${ENROLL_WHERE_ONLY} (it sets inbox_published_at)` }],
  ['chat.set_agent_listen_mode_as', { row: ENROLL, why: `${ENROLL_WHERE_ONLY} (it sets listen_mode)` }],
  ['chat.undo_agent_flood_adjustment', { row: ENROLL, why: `${ENROLL_WHERE_ONLY} (it sets listen_mode and updated_at; user_id also appears in its FROM record definition)` }],
  ['identity.get_agent_join_context', { row: ENROLL, why: `${ENROLL_WHERE_ONLY} (it sets join_context_shown_at)` }],
  ['chat.mark_read', { row: ENROLL, why: `${ENROLL_WHERE_ONLY} (it sets last_read_seq, is_marked_unread, version and updated_at)` }],
  ['chat.mark_stream_read', { row: ENROLL, why: `${ENROLL_WHERE_ONLY} (it sets last_read_seq, is_marked_unread, version and updated_at)` }],
  ['chat.mark_unread', { row: ENROLL, why: `${ENROLL_WHERE_ONLY} (it sets is_marked_unread, version and updated_at)` }],
])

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

  it('no API function locks a chats or workspace row before the conversation line', () => {
    expect(fns.size).toBeGreaterThan(500)
    const rowFirst: string[] = []
    const exempted = new Set<string>()
    for (const [name, fn] of [...fns].sort(([a], [b]) => a.localeCompare(b))) {
      if (!fn.api || fn.trigger) continue
      const trail = events(name)
      const kinds = trail.map(([k]) => k)
      const line = kinds.indexOf('LINE'), row = kinds.indexOf('ROW')
      if (!(line >= 0 && row >= 0 && row < line)) continue
      if (trail[row]![1].includes(BRANCH_ONLY.get(name)?.row ?? '\u0000')) { exempted.add(name); continue }
      rowFirst.push(`${name}\n  row : ${trail[row]![1]}\n  line: ${trail[line]![1]}`)
    }
    console.info(`row before line: ${rowFirst.length}\n${rowFirst.join('\n')}`)
    expect(rowFirst).toEqual([])
    expect([...BRANCH_ONLY.keys()].filter(name => !exempted.has(name))).toEqual([])
  })
})
