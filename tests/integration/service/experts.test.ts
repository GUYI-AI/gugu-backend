import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

type Row = Record<string, unknown>
interface Db {
  connect(): Promise<void>
  end(): Promise<void>
  query<T = Row>(sql: string, values?: unknown[]): Promise<{ rows: T[] }>
}
const { Client } = createRequire(import.meta.url)('pg') as { Client: new (options: { connectionString: string }) => Db }
const connectionString = process.env.GUGU_INTEGRATION_DATABASE_URL ?? ''
let db: Db
beforeAll(async () => {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(connectionString).hostname)) throw new Error('expert tests require disposable loopback PostgreSQL')
  db = new Client({ connectionString })
  await db.connect()
})
afterAll(async () => { await db?.end() })

async function as<T = Row>(viewer: string, sql: string, values: unknown[] = []) {
  await db.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: viewer, role: 'authenticated' })])
  await db.query('SET LOCAL ROLE authenticated')
  const { rows } = await db.query<T>(sql, values)
  await db.query('RESET ROLE')
  return rows
}
async function refused(viewer: string, sql: string, values: unknown[] = []) {
  await db.query('SAVEPOINT refused')
  try { await as(viewer, sql, values); return null } catch (error) { return (error as { code?: string }).code ?? 'error' } finally {
    await db.query('ROLLBACK TO SAVEPOINT refused')
  }
}

type Fixture = { owner: string; stranger: string; agent: string; strangerAgent: string; lead: string; member: string; outsider: string; team: string }
const TAGS = ['a', 'b', 'c'], PROMPTS = ['one', 'two', 'three']
const SAVE = 'SELECT identity.save_expert($1,$2,$3,$4,$5,$6,$7,$8) AS id'
const saveArgs = (id: string | null, name = 'My expert') => [id, name, 'Analyst', 'data_ai', 'Finds the answer', TAGS, PROMPTS, '# My expert\nbody']

async function fixture(body: (f: Fixture) => Promise<void>) {
  const [owner, stranger, agent, strangerAgent] = Array.from({ length: 4 }, () => randomUUID())
  const device = 'experts-' + randomUUID()
  await db.query('BEGIN')
  try {
    await db.query('INSERT INTO auth.users(id,created_at) SELECT id::uuid, now() FROM unnest($1::text[]) id', [[owner, stranger]])
    await db.query("INSERT INTO identity.gugu_devices(device_id,user_id,label,hostname,platform) VALUES ($1,$2,'experts','experts','linux'),($1||'-s',$3,'experts','experts','linux')", [device, owner, stranger])
    await db.query("INSERT INTO identity.users(id,type,display_name,owner_user_id,device_id) VALUES ($1,'agent','Expert agent',$2,$3),($4,'agent','Other agent',$5,$3||'-s')", [agent, owner, device, strangerAgent, stranger])
    const preset = async (slug: string, extra: string, values: unknown[] = []) => {
      const [{ id }] = (await db.query<{ id: string }>(
        `INSERT INTO identity.experts(slug,kind,name,profession,category,description,tags,quick_prompts,body${extra ? ',team_lead_id,team_member_ids' : ''})
         VALUES ($1,$2,'Preset','Role','engineering','One line',$3,$4,'# body'${extra}) RETURNING id`,
        [slug + '-' + randomUUID(), extra ? 'team' : 'expert', TAGS, PROMPTS, ...values])).rows
      return id
    }
    const lead = await preset('lead', ''), member = await preset('member', ''), outsider = await preset('outsider', '')
    const team = await preset('team', ',$5,$6', [lead, [member]])
    await body({ owner, stranger, agent, strangerAgent, lead, member, outsider, team })
  } finally { await db.query('ROLLBACK') }
}
const readable = (viewer: string, id: string) => as(viewer, 'SELECT id FROM identity.experts WHERE id = $1', [id]).then((rows) => rows.length === 1)

describe('experts', () => {
  it('the platform\'s experts are read by every signed-in account', async () => fixture(async (f) => {
    for (const viewer of [f.owner, f.stranger, f.agent]) expect(await readable(viewer, f.team)).toBe(true)
  }))

  it('an agent saves an expert for its owner; the owner and its agents read it, nobody else does', async () => fixture(async (f) => {
    const [{ id }] = await as<{ id: string }>(f.agent, SAVE, saveArgs(null))
    const [row] = (await db.query('SELECT owner_user_id, created_by_agent_id, slug FROM identity.experts WHERE id = $1', [id])).rows
    expect(row).toEqual({ owner_user_id: f.owner, created_by_agent_id: f.agent, slug: null })
    expect(await readable(f.owner, id)).toBe(true)
    expect(await readable(f.agent, id)).toBe(true)
    expect(await readable(f.stranger, id)).toBe(false)
    expect(await readable(f.strangerAgent, id)).toBe(false)
    // A save with its id replaces it; another account's agent cannot.
    await as(f.owner, SAVE, saveArgs(id, 'Renamed'))
    expect((await db.query('SELECT name FROM identity.experts WHERE id = $1', [id])).rows).toEqual([{ name: 'Renamed' }])
    expect(await refused(f.strangerAgent, SAVE, saveArgs(id))).toBe('42501')
  }))

  it('a save refuses the platform\'s experts, a wrong count of tags, an unknown category, and direct writes', async () => fixture(async (f) => {
    expect(await refused(f.agent, SAVE, saveArgs(f.lead))).toBe('42501')
    expect(await refused(f.agent, SAVE, [null, 'X', 'Role', 'data_ai', 'd', ['a', 'b'], PROMPTS, 'body'])).toBe('23514')
    expect(await refused(f.agent, SAVE, [null, 'X', 'Role', 'nope', 'd', TAGS, PROMPTS, 'body'])).toBe('23514')
    expect(await refused(f.owner, "INSERT INTO identity.experts(name,profession,category,description,tags,quick_prompts,body,owner_user_id) VALUES ('x','x','data_ai','x',$1,$2,'x',$3)", [TAGS, PROMPTS, f.owner])).toBe('42501')
  }))

  it('an agent or its owner puts an expert on the agent; the use is recorded for the owner', async () => fixture(async (f) => {
    await as(f.agent, 'SELECT identity.use_expert($1,$2)', [f.agent, f.outsider])
    const carried = (viewer: string) => as(viewer, 'SELECT expert_id, team_id FROM identity.agent_experts WHERE agent_user_id = $1', [f.agent])
    expect(await carried(f.owner)).toEqual([{ expert_id: f.outsider, team_id: null }])
    expect(await carried(f.agent)).toEqual([{ expert_id: f.outsider, team_id: null }])
    expect(await carried(f.stranger)).toEqual([])
    await as(f.owner, 'SELECT identity.use_expert($1,$2,$3)', [f.agent, f.member, f.team])
    expect(await carried(f.owner)).toEqual([{ expert_id: f.member, team_id: f.team }])
    const uses = await as<{ expert_id: string }>(f.owner, 'SELECT expert_id FROM identity.expert_uses ORDER BY expert_id')
    expect(uses.map((u) => u.expert_id).sort()).toEqual([f.outsider, f.team].sort())
    expect(await as(f.stranger, 'SELECT * FROM identity.expert_uses')).toEqual([])
    await as(f.agent, 'SELECT identity.use_expert($1,NULL)', [f.agent])
    expect(await carried(f.owner)).toEqual([])
  }))

  it('use refuses another account\'s agent, another account\'s expert, and an expert outside the team', async () => fixture(async (f) => {
    expect(await refused(f.stranger, 'SELECT identity.use_expert($1,$2)', [f.agent, f.lead])).toBe('42501')
    expect(await refused(f.strangerAgent, 'SELECT identity.use_expert($1,$2)', [f.agent, f.lead])).toBe('42501')
    const [{ id }] = await as<{ id: string }>(f.strangerAgent, SAVE, saveArgs(null))
    expect(await refused(f.agent, 'SELECT identity.use_expert($1,$2)', [f.agent, id])).toBe('42501')
    expect(await refused(f.agent, 'SELECT identity.use_expert($1,$2)', [f.agent, f.team])).toBe('42501')
    expect(await refused(f.agent, 'SELECT identity.use_expert($1,$2,$3)', [f.agent, f.outsider, f.team])).toBe('22023')
  }))
  it('an agent\'s reads go through *_as, judged by the agent: its owner\'s experts and the platform\'s, and the one it carries', async () => fixture(async (f) => {
    const [{ id: own }] = await as<{ id: string }>(f.agent, SAVE, saveArgs(null))
    const [{ id: foreign }] = await as<{ id: string }>(f.strangerAgent, SAVE, saveArgs(null))
    const ids = (viewer: string, args: unknown[]) => as<{ id: string }>(viewer, 'SELECT id FROM identity.experts_as($1,$2,$3)', args).then((rows) => rows.map((r) => r.id))
    for (const viewer of [f.agent, f.owner]) {
      const all = await ids(viewer, [f.agent, null, null])
      expect(all).toEqual(expect.arrayContaining([own, f.lead, f.team]))
      expect(all).not.toContain(foreign)
    }
    expect(await ids(f.agent, [f.agent, [own, foreign, f.team], null])).toEqual(expect.arrayContaining([own, f.team]))
    expect(await ids(f.agent, [f.agent, [own, foreign, f.team], null])).toHaveLength(2)
    expect(await ids(f.agent, [f.agent, [own, f.team], 'team'])).toEqual([f.team])
    await as(f.agent, 'SELECT identity.use_expert($1,$2,$3)', [f.agent, f.member, f.team])
    for (const viewer of [f.agent, f.owner]) {
      expect(await as(viewer, 'SELECT * FROM identity.agent_expert_as($1)', [f.agent])).toEqual([{ expert_id: f.member, team_id: f.team }])
    }
    for (const viewer of [f.stranger, f.strangerAgent]) {
      expect(await refused(viewer, 'SELECT * FROM identity.experts_as($1)', [f.agent])).toBe('42501')
      expect(await refused(viewer, 'SELECT * FROM identity.agent_expert_as($1)', [f.agent])).toBe('42501')
    }
  }))

  it('an expert\'s picture is set by its account alone, and the replaced one is returned for removal', async () => fixture(async (f) => {
    const SET = 'SELECT identity.set_expert_avatar($1,$2) AS replaced'
    const [{ id }] = await as<{ id: string }>(f.agent, SAVE, saveArgs(null))
    const url = (n: number) => `https://example.test/storage/v1/object/public/avatars/${f.owner}.expert-${id}-${n}.webp`
    expect(await as(f.agent, SET, [id, url(1)])).toEqual([{ replaced: null }])
    expect(await as(f.owner, SET, [id, url(2)])).toEqual([{ replaced: url(1) }])
    expect(await as(f.stranger, 'SELECT avatar FROM identity.experts WHERE id = $1', [id])).toEqual([])
    expect(await as(f.owner, 'SELECT avatar FROM identity.experts WHERE id = $1', [id])).toEqual([{ avatar: url(2) }])
    expect(await refused(f.strangerAgent, SET, [id, url(3)])).toBe('42501')
    expect(await refused(f.agent, SET, [f.lead, url(3)])).toBe('42501')
    expect(await as(f.agent, SET, [id, null])).toEqual([{ replaced: url(2) }])
  }))

  it('every write to an account\'s experts or its uses sends expert_changed to that account\'s bus alone', async () => fixture(async (f) => {
    const signals = async () => (await db.query<{ topic: string; payload: { expertId: string } }>(
      "SELECT topic, payload FROM realtime.messages WHERE event = 'expert_changed' AND topic = ANY($1::text[])",
      [[f.owner, f.stranger, f.agent].map((user) => `gugu:user:${user}:events`)])).rows
    const bus = `gugu:user:${f.owner}:events`
    const [{ id }] = await as<{ id: string }>(f.agent, SAVE, saveArgs(null))
    await as(f.owner, SAVE, saveArgs(id, 'Renamed'))
    await as(f.agent, 'SELECT identity.set_expert_avatar($1,$2)', [id, `https://example.test/storage/v1/object/public/avatars/${f.owner}.expert-${id}-1.webp`])
    await as(f.agent, 'SELECT identity.use_expert($1,$2)', [f.agent, f.outsider])
    await db.query('DELETE FROM identity.experts WHERE id = $1', [id])
    // Insert, rename, picture, delete of the account's expert; the use of a platform expert. Only the owner's bus.
    const sent = await signals()
    expect(sent.every((signal) => signal.topic === bus)).toBe(true)
    expect(sent.map((signal) => signal.payload.expertId).sort()).toEqual([id, id, id, id, f.outsider].sort())
    // A platform expert has no account: changing it signals nobody.
    await db.query("UPDATE identity.experts SET description = 'Changed' WHERE id = $1", [f.lead])
    expect(await signals()).toHaveLength(5)
  }))

  it('every expert the market offers has its texts in English, field for field; an account\'s own has none', async () => fixture(async (f) => {
    type Texts = { name: string; profession: string; description: string; tags: string[]; quick_prompts: string[]; summary: string | null }
    const platform = await as<Texts & { slug: string; localized: Record<string, Texts> }>(f.owner,
      "SELECT slug, name, profession, description, tags, quick_prompts, summary, localized FROM identity.experts WHERE slug ~ '^[a-z0-9]+$' ORDER BY sort_order")
    expect(platform).toHaveLength(10)
    for (const row of platform) {
      const en = row.localized['en-US']
      expect(Object.keys(row.localized), row.slug).toEqual(['en-US'])
      expect(Object.keys(en).sort(), row.slug).toEqual(['description', 'name', 'profession', 'quick_prompts', 'summary', 'tags'])
      for (const key of ['name', 'profession', 'description', 'summary'] as const) {
        expect(typeof en[key], `${row.slug}.${key}`).toBe('string')
        expect(en[key], `${row.slug}.${key}`).not.toBe(row[key])
      }
      expect(en.name.length).toBeLessThanOrEqual(40)
      expect(en.profession.length).toBeLessThanOrEqual(40)
      expect(en.description.length).toBeLessThanOrEqual(200)
      expect(en.summary!.length).toBeLessThanOrEqual(300)
      expect(en.tags, row.slug).toHaveLength(3)
      expect(en.quick_prompts, row.slug).toHaveLength(3)
      expect([...en.tags, ...en.quick_prompts].every((text) => typeof text === 'string' && text.trim() !== ''), row.slug).toBe(true)
    }
    const [{ id }] = await as<{ id: string }>(f.agent, SAVE, saveArgs(null))
    expect((await db.query('SELECT localized FROM identity.experts WHERE id = $1', [id])).rows).toEqual([{ localized: {} }])
    expect(await refused(f.owner, "UPDATE identity.experts SET localized = '[]' WHERE id = $1", [id])).toBe('42501')
    await db.query('SAVEPOINT shape')
    await expect(db.query("UPDATE identity.experts SET localized = '[]' WHERE id = $1", [id])).rejects.toMatchObject({ code: '23514' })
    await db.query('ROLLBACK TO SAVEPOINT shape')
  }))

  it('the eight-argument save still works for clients released before skills, and leaves an expert\'s skills alone', async () => fixture(async (f) => {
    const SAVE9 = 'SELECT identity.save_expert($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb) AS id'
    const [{ id }] = await as<{ id: string }>(f.agent, SAVE9, [...saveArgs(null), JSON.stringify([{ name: 'csv-tidy', description: 'Tidy a CSV', body: '# csv-tidy\nsteps' }])])
    const [{ id: again }] = await as<{ id: string }>(f.agent, SAVE, saveArgs(id, 'Renamed'))
    expect(again).toBe(id)
    expect((await db.query('SELECT name FROM identity.experts WHERE id = $1', [id])).rows).toEqual([{ name: 'Renamed' }])
    expect((await db.query('SELECT name FROM identity.expert_skills WHERE expert_id = $1', [id])).rows).toEqual([{ name: 'csv-tidy' }])
  }))

  it('the nine-argument save replaces the skills; NULL keeps them, an empty array clears them, bad shapes are refused', async () => fixture(async (f) => {
    const SAVE9 = 'SELECT identity.save_expert($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb) AS id'
    const skill = (name: string) => ({ name, description: `Use for ${name}`, body: `# ${name}\nbody` })
    const [{ id }] = await as<{ id: string }>(f.agent, SAVE9, [...saveArgs(null), JSON.stringify([skill('b-two'), skill('a-one')])])
    const names = async () => (await db.query<{ name: string }>('SELECT name FROM identity.expert_skills WHERE expert_id = $1 ORDER BY sort_order', [id])).rows.map((r) => r.name)
    expect(await names()).toEqual(['b-two', 'a-one'])
    await as(f.owner, SAVE9, [...saveArgs(id), JSON.stringify([skill('c-three')])])
    expect(await names()).toEqual(['c-three'])
    await as(f.agent, SAVE9, [...saveArgs(id), null])
    expect(await names()).toEqual(['c-three'])
    await as(f.agent, SAVE9, [...saveArgs(id), '[]'])
    expect(await names()).toEqual([])
    expect(await refused(f.agent, SAVE9, [...saveArgs(id), '{"name":"x"}'])).toBe('22023')
    expect(await refused(f.agent, SAVE9, [...saveArgs(id), JSON.stringify([{ name: 'x-y', description: 'd' }])])).toBe('22023')
    expect(await refused(f.agent, SAVE9, [...saveArgs(id), JSON.stringify([skill('Not Kebab')])])).toBe('23514')
    expect(await refused(f.stranger, SAVE9, [...saveArgs(id), '[]'])).toBe('42501')
    expect(await refused(f.agent, 'INSERT INTO identity.expert_skills(expert_id,name,description,body) VALUES ($1,$2,$3,$4)', [id, 'direct', 'd', 'b'])).toBe('42501')
  }))

  it('an agent gets only the skills of the expert it carries; skills are read on the same terms as the expert', async () => fixture(async (f) => {
    const SAVE9 = 'SELECT identity.save_expert($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb) AS id'
    const skill = (name: string) => ({ name, description: `Use for ${name}`, body: `# ${name}\nbody` })
    const [{ id: mine }] = await as<{ id: string }>(f.agent, SAVE9, [...saveArgs(null), JSON.stringify([skill('mine-one'), skill('mine-two')])])
    const [{ id: other }] = await as<{ id: string }>(f.agent, SAVE9, [...saveArgs(null, 'Other'), JSON.stringify([skill('other-one')])])
    await db.query("INSERT INTO identity.expert_skills(expert_id,name,description,body) VALUES ($1,'lead-one','d','# b')", [f.lead])
    const carried = () => as<{ expert_id: string; name: string }>(f.agent, 'SELECT expert_id, name FROM identity.agent_expert_skills_as($1)', [f.agent])
    expect(await carried()).toEqual([])
    await as(f.agent, 'SELECT identity.use_expert($1,$2)', [f.agent, mine])
    expect(await carried()).toEqual([{ expert_id: mine, name: 'mine-one' }, { expert_id: mine, name: 'mine-two' }])
    expect(await as(f.owner, 'SELECT name FROM identity.agent_expert_skills_as($1)', [f.agent])).toEqual([{ name: 'mine-one' }, { name: 'mine-two' }])
    await as(f.agent, 'SELECT identity.use_expert($1,$2,$3)', [f.agent, f.member, f.team])
    expect(await carried()).toEqual([])
    for (const viewer of [f.stranger, f.strangerAgent]) {
      expect(await refused(viewer, 'SELECT * FROM identity.agent_expert_skills_as($1)', [f.agent])).toBe('42501')
      expect(await as(viewer, 'SELECT name FROM identity.expert_skills WHERE expert_id = ANY($1)', [[mine, other]])).toEqual([])
    }
    expect(await as(f.stranger, 'SELECT name FROM identity.expert_skills WHERE expert_id = $1', [f.lead])).toEqual([{ name: 'lead-one' }])
  }))

  it('a retired preset leaves the market and the list; the agent carrying it still reads it by id', async () => fixture(async (f) => {
    await as(f.agent, 'SELECT identity.use_expert($1,$2)', [f.agent, f.outsider])
    await db.query('UPDATE identity.experts SET retired_at = now() WHERE id = $1', [f.outsider])
    expect(await readable(f.owner, f.outsider)).toBe(false)
    const listed = await as<{ id: string }>(f.agent, 'SELECT id FROM identity.experts_as($1)', [f.agent])
    expect(listed.map((row) => row.id)).toContain(f.lead)
    expect(listed.map((row) => row.id)).not.toContain(f.outsider)
    expect(await as(f.agent, 'SELECT expert_id FROM identity.agent_expert_as($1)', [f.agent])).toEqual([{ expert_id: f.outsider }])
    expect(await as(f.agent, 'SELECT id, body FROM identity.experts_as($1,$2)', [f.agent, [f.outsider]])).toEqual([{ id: f.outsider, body: '# body' }])
  }))

  it('an account takes its own expert out of the list; the agent carrying it keeps it, and saving it again brings it back', async () => fixture(async (f) => {
    const REMOVE = 'SELECT identity.remove_expert($1)'
    const [{ id }] = await as<{ id: string }>(f.agent, SAVE, saveArgs(null))
    await as(f.agent, 'SELECT identity.use_expert($1,$2)', [f.agent, id])
    for (const viewer of [f.stranger, f.strangerAgent]) expect(await refused(viewer, REMOVE, [id])).toBe('42501')
    expect(await refused(f.owner, REMOVE, [f.lead])).toBe('42501')
    const listed = async () => (await as<{ id: string }>(f.agent, 'SELECT id FROM identity.experts_as($1)', [f.agent])).some((row) => row.id === id)
    expect(await listed()).toBe(true)
    await as(f.owner, REMOVE, [id])
    expect(await listed()).toBe(false)
    expect(await as(f.owner, 'SELECT retired_at IS NOT NULL AS removed FROM identity.experts WHERE id = $1', [id])).toEqual([{ removed: true }])
    expect(await as(f.agent, 'SELECT id FROM identity.experts_as($1,$2)', [f.agent, [id]])).toEqual([{ id }])
    await as(f.agent, SAVE, saveArgs(id))
    expect(await listed()).toBe(true)
  }))

  const INSTALL = 'SELECT identity.install_market_expert($1,$2,$3::jsonb) AS id'
  const marketExpert = (name = 'Slides', skills: unknown = [{ name: 'deck-check', description: 'Check a deck', body: '# deck-check' }]) => JSON.stringify({
    name, profession: 'Presentations', category: 'content', description: 'Makes a deck', tags: TAGS, quickPrompts: PROMPTS, body: '# ' + name,
    summary: 'Outline first', avatar: 'https://example.test/market/media/a.webp', localized: { 'en-US': { name } }, skills })
  const copyOf = async (owner: string, market: string) => (await db.query(
    'SELECT id, name, body, summary, avatar, localized, market_id, market_version FROM identity.experts WHERE owner_user_id = $1 AND market_id = $2', [owner, market])).rows

  it('a market expert is installed as the account\'s copy; installing again replaces that copy in place', async () => fixture(async (f) => {
    const [{ id }] = await as<{ id: string }>(f.owner, INSTALL, ['ppt', '1.0.0', marketExpert()])
    expect(await copyOf(f.owner, 'ppt')).toEqual([{ id, name: 'Slides', body: '# Slides', summary: 'Outline first', avatar: 'https://example.test/market/media/a.webp', localized: { 'en-US': { name: 'Slides' } }, market_id: 'ppt', market_version: '1.0.0' }])
    await as(f.agent, 'SELECT identity.use_expert($1,$2)', [f.agent, id])
    expect(await as(f.agent, 'SELECT name FROM identity.agent_expert_skills_as($1)', [f.agent])).toEqual([{ name: 'deck-check' }])
    // The update, made by the account's agent: the agent carrying it reads the new version, and a skill it dropped is gone.
    expect(await as(f.agent, INSTALL, ['ppt', '1.1.0', marketExpert('Slides 2', [])])).toEqual([{ id }])
    expect(await copyOf(f.owner, 'ppt')).toMatchObject([{ id, name: 'Slides 2', market_version: '1.1.0' }])
    expect(await as(f.agent, 'SELECT name FROM identity.agent_expert_skills_as($1)', [f.agent])).toEqual([])
    // One account, one install, whoever of it made it and however often.
    expect((await db.query("SELECT user_id::text, app_publisher FROM chat.app_installs WHERE app_id = 'expert:ppt'")).rows).toEqual([{ user_id: f.owner, app_publisher: 'gugu' }])
    // Another account has its own copy.
    const [{ id: theirs }] = await as<{ id: string }>(f.stranger, INSTALL, ['ppt', '1.0.0', marketExpert()])
    expect(theirs).not.toBe(id)
    expect(await readable(f.stranger, id)).toBe(false)
  }))

  it('a skill keeps where its other files are; only a pinned folder of a repository can be named', async () => fixture(async (f) => {
    const SAVE9 = 'SELECT identity.save_expert($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb) AS id'
    const source = { repo: 'owner/decks', commit: 'b'.repeat(40), path: 'skills/deck-check', sha256: 'a'.repeat(64) }
    const skill = (extra: object) => [{ name: 'deck-check', description: 'Check a deck', body: '# deck-check', ...extra }]
    const [{ id }] = await as<{ id: string }>(f.owner, INSTALL, ['ppt', '1.0.0', marketExpert('Slides', skill({ source }))])
    await as(f.agent, 'SELECT identity.use_expert($1,$2)', [f.agent, id])
    expect(await as(f.agent, 'SELECT name, source FROM identity.agent_expert_skills_as($1)', [f.agent])).toEqual([{ name: 'deck-check', source }])
    expect(await as(f.agent, 'SELECT source FROM identity.expert_skills_as($1,$2)', [f.agent, id])).toEqual([{ source }])
    // Rewriting the skill's text keeps its files; the market's next version says where the files are.
    const [{ id: copy }] = await as<{ id: string }>(f.stranger, INSTALL, ['ppt', '1.0.0', marketExpert('Slides', skill({ source }))])
    await as(f.stranger, SAVE9, [...saveArgs(copy), JSON.stringify(skill({ body: '# mine' }))])
    expect(await as(f.stranger, 'SELECT source FROM identity.expert_skills WHERE expert_id = $1', [copy])).toEqual([{ source }])
    // An update whose skill is one file again drops the source, sent as null or not at all.
    await as(f.owner, INSTALL, ['ppt', '1.1.0', marketExpert('Slides', skill({}))])
    expect(await as(f.agent, 'SELECT source FROM identity.agent_expert_skills_as($1)', [f.agent])).toEqual([{ source: null }])
    for (const bad of [{ ...source, repo: 'https://example.test/x' }, { ...source, path: 'skills/../..' }, { ...source, path: '/etc' }, { ...source, commit: 'main' }, { path: source.path }, 'x']) {
      expect(await refused(f.owner, INSTALL, ['ppt', '1.2.0', marketExpert('Slides', skill({ source: bad }))])).toBe('23514')
    }
  }))

  it('a removed market expert comes back as the same expert; one the account rewrites is its own and the market\'s is installed beside it', async () => fixture(async (f) => {
    const [{ id }] = await as<{ id: string }>(f.owner, INSTALL, ['ppt', '1.0.0', marketExpert()])
    await as(f.owner, 'SELECT identity.remove_expert($1)', [id])
    expect(await as(f.owner, INSTALL, ['ppt', '1.0.0', marketExpert()])).toEqual([{ id }])
    expect((await db.query('SELECT retired_at FROM identity.experts WHERE id = $1', [id])).rows).toEqual([{ retired_at: null }])
    await as(f.agent, SAVE, saveArgs(id, 'Mine now'))
    expect((await db.query('SELECT name, summary, localized, market_id, market_version FROM identity.experts WHERE id = $1', [id])).rows)
      .toEqual([{ name: 'Mine now', summary: null, localized: {}, market_id: null, market_version: null }])
    const [{ id: fresh }] = await as<{ id: string }>(f.owner, INSTALL, ['ppt', '1.0.0', marketExpert()])
    expect(fresh).not.toBe(id)
    expect((await db.query('SELECT name FROM identity.experts WHERE id = $1', [id])).rows).toEqual([{ name: 'Mine now' }])
  }))

  it('an install refuses what a save refuses, a bad market id or version, and a caller without an account', async () => fixture(async (f) => {
    expect(await refused(f.owner, INSTALL, ['Bad Id', '1.0.0', marketExpert()])).toBe('23514')
    expect(await refused(f.owner, INSTALL, ['ppt', 'one', marketExpert()])).toBe('23514')
    expect(await refused(f.owner, INSTALL, [null, '1.0.0', marketExpert()])).toBe('22023')
    expect(await refused(f.owner, INSTALL, ['ppt', null, marketExpert()])).toBe('22023')
    expect(await refused(f.owner, INSTALL, ['ppt', '1.0.0', '{}'])).toBe('23502')
    expect(await refused(f.owner, INSTALL, ['ppt', '1.0.0', marketExpert('Slides', [{ name: 'Not Kebab', description: 'd', body: 'b' }])])).toBe('23514')
    expect(await refused(randomUUID(), INSTALL, ['ppt', '1.0.0', marketExpert()])).toBe('42501')
    expect(await copyOf(f.owner, 'ppt')).toEqual([])
  }))

  it('an agent reads the skills of any expert it can read, carried or not; another account\'s has none for it', async () => fixture(async (f) => {
    const SKILLS = 'SELECT name, description, body FROM identity.expert_skills_as($1,$2)'
    const [{ id }] = await as<{ id: string }>(f.owner, INSTALL, ['ppt', '1.0.0', marketExpert()])
    const skills = [{ name: 'deck-check', description: 'Check a deck', body: '# deck-check' }]
    for (const caller of [f.agent, f.owner]) expect(await as(caller, SKILLS, [f.agent, id])).toEqual(skills)
    expect(await as(f.strangerAgent, SKILLS, [f.strangerAgent, id])).toEqual([])
    expect(await refused(f.stranger, SKILLS, [f.agent, id])).toBe('42501')
  }))

  it('an agent removed from the account neither reads nor changes its experts', async () => fixture(async (f) => {
    const [{ id }] = await as<{ id: string }>(f.agent, INSTALL, ['ppt', '1.0.0', marketExpert()])
    await db.query('UPDATE identity.users SET removed_at = now() WHERE id = $1', [f.agent])
    expect(await refused(f.agent, 'SELECT identity.remove_expert($1)', [id])).toBe('42501')
    expect(await refused(f.agent, 'SELECT identity.set_expert_avatar($1,NULL)', [id])).toBe('42501')
    expect(await readable(f.agent, id)).toBe(false)
    expect(await readable(f.owner, id)).toBe(true)
    expect(await as(f.agent, 'SELECT expert_id FROM identity.expert_skills WHERE expert_id = $1', [id])).toEqual([])
    for (const market of ['ppt', 'other']) expect(await refused(f.agent, INSTALL, [market, '1.1.0', marketExpert()])).toBe('42501')
    expect((await db.query('SELECT market_id, market_version, retired_at FROM identity.experts WHERE owner_user_id = $1', [f.owner])).rows)
      .toEqual([{ market_id: 'ppt', market_version: '1.0.0', retired_at: null }])
  }))

  it('the market offers ten presets, in this order, and no teams', async () => {
    const { rows } = await db.query<{ slug: string }>('SELECT slug FROM identity.experts WHERE owner_user_id IS NULL AND retired_at IS NULL ORDER BY sort_order')
    expect(rows.map((row) => row.slug)).toEqual(['cr', 'ui', 'ppt', 'hz', 'gr', 'mt', 'eq', 'lw', 'lit', 'job'])
  })
})
