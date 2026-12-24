import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * What folder rules cost (20261205010000_folder_rules), read from the database's own clock: the time PostgreSQL
 * spends in the trigger workspace_items_rules per folder write (EXPLAIN ANALYZE reports each trigger's time and calls).
 * The limits asserted are loose on purpose (several times what a slow shared test machine measures); the numbers
 * themselves are printed, and docs/folder-rules.md records one run.
 */
let database: pg.Client
let owner: string
let group: string
let folder: string

type TriggerCost = { calls: number; perCall: number }
/** Milliseconds per call in the rules trigger for one statement that writes many folder rows. */
async function ruleTime(sql: string, values: unknown[]): Promise<TriggerCost> {
  const { rows } = await database.query<{ 'QUERY PLAN': Array<{ Triggers: Array<{ 'Trigger Name': string; Time: number; Calls: number }> }> }>(
    `EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, values)
  const trigger = rows[0]!['QUERY PLAN'][0]!.Triggers.find((entry) => entry['Trigger Name'] === 'workspace_items_rules')
  if (!trigger) throw new Error('the rules trigger did not fire')
  return { calls: trigger.Calls, perCall: trigger.Time / trigger.Calls }
}
const INSERT_MANY = `INSERT INTO chat.workspace_items (chat_id, parent_id, kind, filename, content_type, inline_text, created_by)
  SELECT $1, $2, 'document', $3 || n || '.md', 'text/markdown', '', $4 FROM generate_series(1, $5::int) n`
async function setRules(text: string) {
  await database.query('INSERT INTO chat.workspace_rules (chat_id, source, program) VALUES ($1,$2,chat.folder_rules_compile($2)) '
    + 'ON CONFLICT (chat_id) DO UPDATE SET source = EXCLUDED.source, program = EXCLUDED.program', [group, text])
}
const report = (label: string, value: string) => console.log(`folder-rules cost | ${label} | ${value}`)
const ms = (value: number) => `${value.toFixed(3)} ms`

beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? process.env.GUGU_DATABASE_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('folderRulesCost.test requires a loopback PostgreSQL database')
  }
  database = new pg.Client({ connectionString: url.href })
  await database.connect()
})
afterAll(async () => { await database?.end() })
beforeEach(async () => {
  await database.query('BEGIN')
  owner = randomUUID()
  group = randomUUID()
  await database.query(`INSERT INTO auth.users (id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES ($1,'authenticated','authenticated',$2,'{"provider":"email","providers":["email"]}','{}',now(),now())`, [owner, `${owner}@folder-rules-cost.invalid`])
  await database.query(`INSERT INTO identity.users (id, type, display_name) VALUES ($1,'human','Owner')
    ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name`, [owner])
  await database.query("INSERT INTO chat.chats (id, kind, name, creator_user_id) VALUES ($1,'group','Folder rules cost',$2)", [group, owner])
  await database.query("INSERT INTO chat.chat_members (chat_id, user_id, role) VALUES ($1,$2,'owner')", [group, owner])
  folder = (await database.query<{ id: string }>(`INSERT INTO chat.workspace_items (chat_id, kind, filename, content_type, created_by)
    VALUES ($1,'folder','contracts','inode/directory',$2) RETURNING id`, [group, owner])).rows[0]!.id
})
afterEach(async () => { await database?.query('ROLLBACK') })

// The longest condition a statement may have: 16 comparisons joined 15 times, 63 nodes, every one of them evaluated.
const LONGEST = Array.from({ length: 16 }, (_, n) => n % 4 ? 'size<0' : `name.matches(r"^d${n}-")`).join('||')
const LARGEST = `match "/contracts/**" {\n${Array.from({ length: 64 }, () => `  deny create if ${LONGEST}`).join('\n')}\n}`

describe('the cost of folder rules per folder write', () => {
  it('one write: no rules, ordinary rules, rules that look at the actor, and the largest rules a chat can save', async () => {
    const without = await ruleTime(INSERT_MANY, [group, folder, 'a', owner, 300])
    report('a chat without rules, per write', ms(without.perCall))
    expect(without).toMatchObject({ calls: 300 })
    expect(without.perCall).toBeLessThan(0.5)

    await setRules('')
    const emptied = await ruleTime(INSERT_MANY, [group, folder, 'b', owner, 300])
    report('rules emptied, per write', ms(emptied.perCall))
    expect(emptied.perCall).toBeLessThan(0.5)

    await setRules(`match "/contracts/**" {
      deny create, rename if kind != "folder" && !name.matches(r"^[a-z][0-9]+\\.md$") : "Name them a1.md"
      deny delete
    }
    match "/board/*" { deny create, rename, move, delete }`)
    const ordinary = await ruleTime(INSERT_MANY, [group, folder, 'c', owner, 300])
    report('ordinary rules (2 blocks, 3 statements, one regular expression), per write', ms(ordinary.perCall))
    expect(ordinary.perCall).toBeLessThan(5)

    await setRules(`match "/contracts/**" {
      deny create unless actor.role in ["owner", "admin"] || actor.is_creator && actor.kind == "human"
    }`)
    const actor = await ruleTime(INSERT_MANY, [group, folder, 'd', owner, 300])
    report('rules that look at the actor (role, kind, is_creator), per write', ms(actor.perCall))
    expect(actor.perCall).toBeLessThan(5)

    await setRules(LARGEST)
    const largest = await ruleTime(INSERT_MANY, [group, folder, 'e', owner, 50])
    report('the largest rules (64 statements of 63 nodes, all evaluated), per write', ms(largest.perCall))
    expect(largest.perCall).toBeLessThan(400)
  })

  it('moving a folder of 5000 entries under rules that check each of them', async () => {
    await database.query("SET LOCAL session_replication_role = 'replica'")
    await database.query(INSERT_MANY, [group, folder, 'f', owner, 5000])
    await database.query("SET LOCAL session_replication_role = 'origin'")
    await setRules(`match "/contracts/**" { deny delete if kind == "folder" }
      match "/archive/**" { deny create if kind != "folder" && !name.matches(r"^f[0-9]+\\.md$") }`)
    const moved = await ruleTime('UPDATE chat.workspace_items SET filename = $2 WHERE id = $1', [folder, 'archive'])
    report('renaming a folder of 5000 entries, each leaving one scope and entering another', ms(moved.perCall))
    expect(moved.calls).toBe(1)
    expect(moved.perCall).toBeLessThan(20_000)
  })

  it('saving the largest rules', async () => {
    const started = performance.now()
    await database.query('SELECT chat.folder_rules_compile($1)', [LARGEST])
    const took = performance.now() - started
    report(`saving the largest rules (${LARGEST.length} characters, 64 statements of 63 nodes)`, ms(took))
    expect(took).toBeLessThan(10_000)
  })

  it('regular expressions that make a backtracking engine crawl stay quick on a 255-character name', async () => {
    const name = `${'a'.repeat(254)}!`
    for (const pattern of ['^(a+)+$', '^(a|aa)+$', '^(a*)*b$', '^(?:.*a){20}$', '(x+x+)+y', '^([a-z]+[0-9]*)+$', '^(a{1,10}){1,64}b$']) {
      const { rows } = await database.query<{ took: number; hit: boolean }>(
        `WITH c AS MATERIALIZED (SELECT chat.folder_rules_compile($1)->'blocks'->0->'statements'->0->'cond' AS cond),
              t AS MATERIALIZED (SELECT clock_timestamp() AS at),
              r AS MATERIALIZED (SELECT bool_or(chat.folder_rules_eval(c.cond, jsonb_build_object('name', $2::text || n))::boolean) AS hit
                                   FROM c, t, generate_series(1, 200) n)
         SELECT extract(epoch FROM clock_timestamp() - t.at) * 1000 / 200 AS took, r.hit FROM t, r`,
        [`match "/a" { deny create if name.matches(r"${pattern}") }`, name])
      report(`regular expression ${pattern} on a 255-character name that does not match, per evaluation`, ms(Number(rows[0]!.took)))
      expect(rows[0]!.hit, pattern).toBe(false)
      expect(Number(rows[0]!.took), pattern).toBeLessThan(20)
    }
  })
})
