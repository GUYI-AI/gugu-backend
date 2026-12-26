import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const foundationFile = fileURLToPath(new URL('../supabase/migrations/20261021000000_foundation.sql', import.meta.url))
export const foundationSql = readFileSync(foundationFile, 'utf8')
export const foundationDigest = createHash('sha256').update(foundationSql).digest('hex')

const migrationsDir = fileURLToPath(new URL('../supabase/migrations/', import.meta.url))
// Reviewed rewrites of already-installed releases. Keep the old ledger row untouched: a database that
// recorded previousDigest skips the body, a new installation runs the reviewed one.
const reviewedRewrites = [
  // Comment only.
  { version: '20261220060000_cron_jobs_after_install_lock',
    previousDigest: '81273878cae1a413e5ce2ebffe2ffe82c5e87d4f60075a3f65f814d33a74c088',
    digest: '0c15368bdb2c01e00f62cad773b772fd823a5a794322d1cd47f4d4d50f0ef586' },
]

/** One release file as the installer reads it; throws when its body breaks a release rule. */
export function releaseFromFile(file, sql) {
  const version = file.slice(0, -4)
  const digest = createHash('sha256').update(sql).digest('hex')
  const release = { version, sql, digest }
  const rewrite = reviewedRewrites.find((r) => r.version === version)
  if (rewrite) {
    if (digest !== rewrite.digest) throw new Error('Rewritten release differs from the reviewed body: ' + version)
    release.previousDigest = rewrite.previousDigest
  }
  // PostgreSQL ends line comments at CR as well as LF. Normalize before both
  // directive detection and comment removal so a CR cannot hide another statement.
  const normalizedSql = sql.replace(/\r\n?/g, '\n')
  if (normalizedSql.startsWith('-- gugu:transaction off\n')) {
    // A single statement is required: even a multi-statement simple query creates an implicit transaction.
    // Only strip leading comments, before SQL starts. Removing comment-looking
    // lines inside a quoted value or block comment could hide a real separator.
    const statement = normalizedSql.replace(/^(?:[ \t]*--[^\n]*(?:\n|$)|[ \t]*\n)+/, '').trim()
    const match = /^CREATE INDEX CONCURRENTLY IF NOT EXISTS ([a-z_][a-z_0-9]*) ON (([a-z_][a-z_0-9]*)\.[a-z_][a-z_0-9]*)\b[^;]+;$/i.exec(statement)
    const validation = /^ALTER TABLE ([a-z_][a-z_0-9]*)\.([a-z_][a-z_0-9]*) VALIDATE CONSTRAINT ([a-z_][a-z_0-9]*);$/i.exec(statement)
    if (match) Object.assign(release, { concurrentIndex: match[3] + '.' + match[1], indexedTable: match[2] })
    else if (validation) release.constraintValidation = { table: (validation[1] + '.' + validation[2]).toLowerCase(), constraint: validation[3].toLowerCase() }
    else throw new Error('Nontransactional release must contain one CREATE INDEX CONCURRENTLY IF NOT EXISTS or ALTER TABLE VALIDATE CONSTRAINT: ' + version)
  }
  return release
}

/** Releases after the foundation, in file order. All other published files remain immutable. */
export const releases = readdirSync(migrationsDir)
  .filter((file) => /^\d{14}_[a-z0-9_]+\.sql$/.test(file) && file !== '20261021000000_foundation.sql')
  .sort()
  .map((file) => releaseFromFile(file, readFileSync(migrationsDir + file, 'utf8')))

// @@@baseline-swap - the foundation file is the state after the first public release, which had a smaller
// foundation and 528 releases. An installation that recorded all of them already has this schema: their ledger rows go and the foundation row takes
// this file's digest; no object or data changes. Remove this block once no installation carries the old rows.
const replaced = { count: 528, last: '20261219100000_reply_to_card_is_a_message',
  versions: 'c77afee67cbcc6e0b17d57631f40347b5bfbbccc8133f0376a2981cfcb705705' }
async function completedFirstRelease(query) {
  const rows = await query("SELECT version FROM gugu_install.releases WHERE version<>'foundation-v1' AND version<='" + replaced.last + "'", true)
  const versions = createHash('sha256').update(rows.map((row) => row.version).sort().join('\n')).digest('hex')
  if (versions !== replaced.versions) {
    // An unfinished installation looks the same as a server from a later foundation, which holds data: never advise a reset.
    throw new Error('This source does not recognise the starting point of this database (it has ' + rows.length + ' of the ' + replaced.count
      + ' releases of the first public version). Leave the database as it is and use a matching or newer source')
  }
}
export async function adoptBaseline(query) {
  await completedFirstRelease(query)
  await query(`BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1',0));
DELETE FROM gugu_install.releases WHERE version<>'foundation-v1' AND version<='${replaced.last}';
UPDATE gugu_install.releases SET digest='${foundationDigest}' WHERE version='foundation-v1';
COMMIT;`)
}

// @@@one-search-partition - the foundation gives message search eight partitions, for a server with many groups. Each has a
// PGroonga index that takes about 55 MB from its first message, so a few messages in many groups fill a small database.
// While the table is new and empty, one partition takes their place. The parent gives it the same columns and indexes.
const oneSearchPartition = `DO $partitions$
DECLARE p regclass;
BEGIN
  FOR p IN SELECT inhrelid::regclass FROM pg_inherits WHERE inhparent = 'chat.message_search_docs'::regclass LOOP
    EXECUTE 'DROP TABLE ' || p;
  END LOOP;
  CREATE TABLE chat.message_search_docs_0 PARTITION OF chat.message_search_docs FOR VALUES WITH (modulus 1, remainder 0);
  GRANT SELECT, INSERT, DELETE, UPDATE ON TABLE chat.message_search_docs_0 TO service_role;
END $partitions$;`

/**
 * query runs a complete SQL request on one connection. searchPartitions (8 or 1) is chosen here once, for a new
 * installation; an installed database keeps what it has.
 */
export async function installFoundation(query, { searchPartitions = 8 } = {}) {
  if (![1, 8].includes(searchPartitions)) throw new Error('Message search has 1 or 8 partitions')
  const [state] = await query(`SELECT current_setting('server_version_num')::integer AS version,
    to_regnamespace('identity') IS NOT NULL AS has_identity,
    to_regnamespace('billing') IS NOT NULL AS has_billing,
    to_regclass('gugu_install.releases') IS NOT NULL AS has_ledger,
    to_regclass('auth.users') IS NOT NULL AND to_regclass('storage.objects') IS NOT NULL
      AND to_regclass('realtime.messages') IS NOT NULL AS has_platform`, true)
  if (!state || Number(state.version) < 170000) throw new Error('Gugu foundation requires PostgreSQL 17 or newer')
  if (!state.has_platform) throw new Error('Initialize Supabase Auth, Storage and Realtime before installing the foundation')
  if (state.has_ledger) {
    if (state.has_billing) throw new Error('This database has an extension installed. Run setup with --extension <its checkout>')
    if (!state.has_identity) throw new Error('This is not a standalone community foundation')
    const recorded = async () => {
      const rows = await query("SELECT digest FROM gugu_install.releases WHERE version='foundation-v1'", true)
      return rows.length === 1 ? rows[0].digest : null
    }
    if (await recorded() !== foundationDigest) await adoptBaseline(query)
    if (await recorded() !== foundationDigest) throw new Error('Installed foundation differs; use a matching or newer source, never reset its ledger')
    return { installed: false, digest: foundationDigest }
  }
  if (state.has_identity || state.has_billing) throw new Error('Use a new dedicated project; this database already contains Gugu or official service schemas')
  await query(`BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1',0));
DO $fresh$ BEGIN
  IF to_regnamespace('identity') IS NOT NULL OR to_regnamespace('billing') IS NOT NULL OR to_regnamespace('chat') IS NOT NULL OR to_regnamespace('gugu_install') IS NOT NULL THEN
    RAISE EXCEPTION 'Foundation requires a fresh dedicated project';
  END IF;
END $fresh$;
${foundationSql}
${searchPartitions === 1 ? oneSearchPartition : ''}
CREATE TABLE gugu_install.releases(version text PRIMARY KEY,digest text NOT NULL,installed_at timestamptz NOT NULL DEFAULT now());
REVOKE ALL ON gugu_install.releases FROM PUBLIC,anon,authenticated;
INSERT INTO gugu_install.releases(version,digest) VALUES('foundation-v1','${foundationDigest}');
COMMIT;`)
  const [result] = await query("SELECT digest FROM gugu_install.releases WHERE version='foundation-v1'", true)
  if (result?.digest !== foundationDigest) throw new Error('Foundation installation could not be verified')
  // PGroonga keeps the files of a dropped index until it is asked to clean up.
  if (searchPartitions === 1) await query('SELECT extensions.pgroonga_vacuum()')
  return { installed: true, digest: foundationDigest }
}

export async function authAuditIndexPresent(query) {
  const [state] = await query(`SELECT
    to_regclass('auth.audit_log_entries_created_at_id_idx') IS NOT NULL AS present,
    EXISTS (SELECT 1 FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid
      JOIN pg_class t ON t.oid=x.indrelid JOIN pg_am am ON am.oid=i.relam
      WHERE x.indrelid='auth.audit_log_entries'::regclass
        AND i.oid=to_regclass('auth.audit_log_entries_created_at_id_idx') AND i.relowner=t.relowner
        AND x.indisvalid AND x.indisready AND NOT x.indisunique AND am.amname='btree'
        AND x.indpred IS NULL AND x.indexprs IS NULL AND x.indnatts=2 AND x.indnkeyatts=2
        AND x.indoption[0]=0 AND x.indoption[1]=0
        AND pg_get_indexdef(i.oid,1,true)='created_at' AND pg_get_indexdef(i.oid,2,true)='id') AS usable`, true)
  if (!state || typeof state.present !== 'boolean') throw new Error('Cannot verify the Auth audit time index')
  if (state.present && state.usable !== true) throw new Error('Existing Auth audit time index is invalid or differs; stop for review')
  return state.present
}

// Releases that were published earlier and are no longer part of this source. A database that recorded one keeps the
// ledger row and the objects it created; installation carries on. Only the versions listed here are accepted.
const movedReleases = new Set(['20261222130000_organization_colleagues', '20261225050000_terms_consent', '20261225010000_sign_in_by_phone'])

/** Verify the whole ledger before doing work, preserving source order even for backfilled versions. */
export async function pendingReleases(query) {
  const rows = await query("SELECT version,digest FROM gugu_install.releases WHERE version<>'foundation-v1'", true)
  const installed = new Map(rows.map((row) => [row.version, row.digest]))
  for (const version of installed.keys()) {
    if (!movedReleases.has(version) && !releases.some((release) => release.version === version)) throw new Error('Database has release ' + version + ' that this source does not know; use a matching or newer source')
  }
  for (const release of releases) {
    if (installed.has(release.version) && installed.get(release.version) !== release.digest && installed.get(release.version) !== release.previousDigest) throw new Error('Installed release ' + release.version + ' differs from source; publish changes as a new release file')
  }
  return releases.filter((release) => !installed.has(release.version))
}

/** Reads only. Throws when this source cannot bring the installed database up to date, for the reason its installation would. */
export async function verifyInstalled(query) {
  const [foundation] = await query("SELECT digest FROM gugu_install.releases WHERE version='foundation-v1'", true)
  // The installation replaces the rows of the first public release, so only after that can the later ones be compared.
  if (foundation?.digest !== foundationDigest) await completedFirstRelease(query)
  else await pendingReleases(query)
}

export function isStandalone(release) {
  return Boolean(release.concurrentIndex || release.constraintValidation)
}

/** One release and its ledger row, committed together. */
function releaseScript(release) {
  return `BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('gugu:foundation-install:v1',0));
DO $guard$ BEGIN
  IF EXISTS (SELECT 1 FROM gugu_install.releases WHERE version='${release.version}') THEN
    RAISE EXCEPTION 'Release ${release.version} was installed concurrently';
  END IF;
END $guard$;
${isStandalone(release) ? '' : release.sql}
INSERT INTO gugu_install.releases(version,digest) VALUES('${release.version}','${release.digest}');
COMMIT;`
}

/** The caller runs marked statements as individual requests, outside any enclosing transaction. */
export async function installRelease(query, release) {
  if (release.concurrentIndex) {
    // An interrupted build leaves an invalid index. Drop only that: this release's name on its table, with no build running.
    // On another table the name is taken, valid index or not: IF NOT EXISTS would build nothing, and the release be recorded.
    const left = await concurrentIndex(query, release)
    if (left && !left.ours) throw new Error(`Index ${release.concurrentIndex} exists on another table; rename or remove it, then run the installer again`)
    if (left?.building) throw new Error(`Index ${release.concurrentIndex} is being built by another session; run the installer again when it has ended`)
    // Both statements wait for older transactions. Each wait ends here (55P03); running the installer again goes on from here.
    await query("SET lock_timeout = '60s'")
    if (left && !left.usable) await query('DROP INDEX CONCURRENTLY ' + release.concurrentIndex)
    await query(release.sql)
    await query('RESET lock_timeout')
    if (!(await concurrentIndex(query, release))?.usable) throw new Error('Concurrent index was not built: ' + release.concurrentIndex)
  }
  if (release.constraintValidation) {
    await query(release.sql)
    const { table, constraint } = release.constraintValidation
    const [state] = await query(`SELECT convalidated FROM pg_constraint WHERE conrelid=to_regclass('${table}') AND conname='${constraint}'`, true)
    if (!state?.convalidated) throw new Error('Constraint was not validated: ' + table + '.' + constraint)
  }
  await query(releaseScript(release))
}

/** Consecutive releases that can share a request. Marked statements always go alone. */
function nextBatch(pending, limit) {
  const batch = [pending[0]]
  if (isStandalone(pending[0])) return batch
  let size = pending[0].sql.length
  for (const release of pending.slice(1, limit)) {
    size += release.sql.length
    if (isStandalone(release) || size > 400_000) break
    batch.push(release)
  }
  return batch
}

/**
 * onRelease(version, position, total) is called before each release; position counts all releases, installed ones included.
 * batchSize sends several releases in one request. Each still commits on its own, so a failure keeps the earlier ones.
 */
export async function installReleases(query, { deferConcurrentIndexes, deferNontransactional = deferConcurrentIndexes, onRelease, batchSize = 1 } = {}) {
  const applied = []
  let pending = await pendingReleases(query)
  while (pending.length) {
    // Older overlay callers still use this option. Stop at the boundary: never skip ahead.
    if (deferNontransactional && isStandalone(pending[0])) break
    const batch = nextBatch(pending, batchSize)
    for (const release of batch) onRelease?.(release.version, releases.indexOf(release) + 1, releases.length)
    try {
      if (batch.length === 1) await installRelease(query, batch[0])
      else await query(batch.map(releaseScript).join('\n'))
    }
    catch (error) {
      // The ledger tells which release of the batch stopped.
      const failed = batch.length === 1 ? batch[0] : (await pendingReleases(query).catch(() => batch))[0] ?? batch[0]
      // Same error object: callers keep its SQLSTATE code.
      if (error instanceof Error) error.message = 'Release ' + failed.version + ' (' + (releases.indexOf(failed) + 1) + ' of ' + releases.length + ') failed: ' + error.message
      throw error
    }
    applied.push(...batch.map((release) => release.version))
    pending = pending.slice(batch.length)
  }
  return { applied, versions: releases.map((release) => release.version) }
}

async function concurrentIndex(query, release) {
  const [index] = await query(`SELECT indisvalid AND indisready AS usable, indrelid=to_regclass('${release.indexedTable}') AS ours,
    EXISTS (SELECT 1 FROM pg_stat_progress_create_index p WHERE p.index_relid=i.indexrelid) AS building
    FROM pg_index i WHERE indexrelid=to_regclass('${release.concurrentIndex}')`, true)
  return index
}
