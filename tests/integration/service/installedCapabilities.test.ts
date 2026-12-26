// 20261226070000_installed_capabilities: what public.capabilities() tells a client, before and after the release. Every
// case rolls back.
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { rewindLaterReleases } from '../../support/opsRollback'
import { releases } from '../../../scripts/foundation.mjs'

const RELEASE = '20261226070000_installed_capabilities'
let db: pg.Client
beforeAll(async () => {
  const url = new URL(process.env.GUGU_INTEGRATION_DATABASE_URL ?? '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('installedCapabilities requires disposable loopback PostgreSQL')
  db = new pg.Client({ connectionString: url.href }); await db.connect()
})
afterAll(async () => { await db?.end() })
beforeEach(async () => { await db.query('BEGIN') })
afterEach(async () => { await db.query('ROLLBACK') })

/** The names a client gets, in order, signed in or not. */
async function told(): Promise<string[]> {
  const answers = []
  for (const role of ['anon', 'authenticated']) {
    await db.query('SET LOCAL ROLE ' + role)
    answers.push((await db.query('SELECT public.capabilities() AS answer')).rows[0].answer.capabilities)
    await db.query('RESET ROLE')
  }
  expect(answers[0]).toEqual(answers[1])
  return answers[0]
}
const hook = (body: string) => db.query(`CREATE OR REPLACE FUNCTION hooks.capabilities() RETURNS text[]
  LANGUAGE sql STABLE SET search_path = pg_catalog AS $hook$ ${body} $hook$`)
const before = () => rewindLaterReleases(db, { through: 'rollback-installed-capabilities.sql' })
const release = () => db.query(releases.find(entry => entry.version === RELEASE)!.sql)
const functions = async () => (await db.query(`SELECT proname, prosrc, proacl::text AS acl FROM pg_proc
  WHERE pronamespace = 'hooks'::regnamespace AND proname LIKE 'capabilities%' ORDER BY proname`)).rows
// What setup left in front of an operator's function before this release.
const wrap = () => db.query(`ALTER FUNCTION hooks.capabilities() RENAME TO capabilities_before_files;
  CREATE FUNCTION hooks.capabilities() RETURNS text[] LANGUAGE sql STABLE SET search_path = pg_catalog
  AS $body$ SELECT array_append(array_remove(hooks.capabilities_before_files(), 'collab_files'), 'collab_files') $body$;
  REVOKE ALL ON FUNCTION hooks.capabilities() FROM PUBLIC, anon, authenticated, service_role`)

it('names what the hook answers, then what this server declares, each once', async () => {
  expect(await told()).toEqual([])
  await db.query("INSERT INTO gugu_install.capabilities(name) VALUES ('zebra'), ('shared'), ('apple')")
  expect(await told()).toEqual(['zebra', 'shared', 'apple'])
  await hook("SELECT ARRAY['team_org', 'shared']")
  expect(await told()).toEqual(['team_org', 'shared', 'zebra', 'apple'])
})

it('lets no client role read or write the declarations', async () => {
  for (const role of ['anon', 'authenticated', 'service_role']) {
    expect((await db.query(`SELECT has_table_privilege($1, 'gugu_install.capabilities', 'SELECT,INSERT,UPDATE,DELETE') AS may`, [role])).rows)
      .toEqual([{ may: false }])
  }
})

it('leaves the answer of an installation whose extension names everything as it was, order included', async () => {
  await before()
  await hook("SELECT ARRAY['billing', 'team_org', 'collab_files', 'platform_models']")
  const answer = await told(), installed = await functions()
  await release()
  expect(await told()).toEqual(answer)
  expect(answer).toEqual(['billing', 'team_org', 'collab_files', 'platform_models'])
  expect(await functions()).toEqual(installed)
})

it('takes off the wrapper setup used to make and gives the operator function its name back', async () => {
  await before()
  await hook("SELECT ARRAY[coalesce(current_setting('gugu.test_extension', true), 'custom')]")
  const own = await functions()
  await wrap()
  const answer = await told()
  expect(answer).toEqual(['custom', 'collab_files'])
  await release()
  expect(await told()).toEqual(answer)
  expect(await functions()).toEqual(own)
  await db.query("SET LOCAL gugu.test_extension = 'changed_later'")
  expect(await told()).toEqual(['changed_later', 'collab_files'])
})

it('keeps what an operator wrote into the hook as the documentation used to say, and names documents once', async () => {
  await before()
  await hook("SELECT ARRAY['mine', 'collab_files']::text[]")
  const own = await functions()
  await release()
  expect(await told()).toEqual(['mine', 'collab_files'])
  // The next setup declares the service too.
  await db.query("INSERT INTO gugu_install.capabilities(name) VALUES ('collab_files') ON CONFLICT DO NOTHING")
  expect(await told()).toEqual(['mine', 'collab_files'])
  expect(await functions()).toEqual(own)
})

it('keeps the function of an extension that has replaced the wrapper', async () => {
  await before()
  await wrap()
  await hook("SELECT ARRAY['team_org']")
  await release()
  expect(await told()).toEqual(['team_org'])
  expect((await functions()).map(row => row.proname)).toEqual(['capabilities'])
})

it.each([
  ['added a name', "SELECT array_append(array_remove(hooks.capabilities_before_files(), 'collab_files'), 'collab_files') || ARRAY['mine']"],
  ['calls the older function in another spelling', `SELECT HOOKS."capabilities_before_files"() || ARRAY['collab_files', 'mine']`],
])('leaves a wrapper alone whose operator %s', async (_, body) => {
  await before()
  await hook("SELECT ARRAY['own']")
  await wrap()
  await hook(body)
  const installed = await functions()
  await release()
  expect(await told()).toEqual(['own', 'collab_files', 'mine'])
  expect(await functions()).toEqual(installed)
})

it.each([
  ['nothing', 'SELECT NULL::text[]', []],
  ['an empty name', "SELECT ARRAY['mine', NULL]::text[]", ['mine', null]],
])('still names the declared services when the hook answers %s', async (_, body, own) => {
  await hook(body)
  await db.query("INSERT INTO gugu_install.capabilities(name) VALUES ('collab_files')")
  expect(await told()).toEqual([...own, 'collab_files'])
})

it('rolls back without clients losing documents, and not under an extension that declares its own', async () => {
  await db.query("INSERT INTO gugu_install.capabilities(name) VALUES ('collab_files')")
  await before()
  expect(await told()).toEqual(['collab_files'])
  expect((await functions()).map(row => row.proname)).toEqual(['capabilities', 'capabilities_before_files'])
  await release()
  await db.query("INSERT INTO gugu_install.capabilities(name) VALUES ('team_org')")
  await db.query("INSERT INTO gugu_install.releases(version,digest) VALUES ($1,'test')", [RELEASE])
  await expect(rewindLaterReleases(db, { refuse: 'rollback-installed-capabilities.sql', execution: 'once' })).rejects.toThrow('roll it back first')
})
