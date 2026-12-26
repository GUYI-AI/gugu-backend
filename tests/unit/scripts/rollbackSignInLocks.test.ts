import { readdirSync, readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const ops = new URL('../../../ops/', import.meta.url)
// Published before this check; they are not rewritten.
const older = [
  'bots-as-agents',
  'comment-default-recipients',
  'device-host-state-columns',
  'expert-presets-retired',
  'files-api',
  'topic-source-not-system',
]
// They do not poll. Each ran 20 times with about 80 sign-ups a second going on: none failed, on either side.
const measured = [
  'agent-rows-follow-conversations', // gives up a lock after 40 ms; a sign-up took 58 ms at most
  'erasure-while-others-send', // 27 ms at most; not measured while something else holds auth.users for long
  'friend-requests-own-rows-first', // gives up a lock after 40 ms; 39 ms at most
]

const signInLock = /\b(?:(?:CREATE|ALTER|DROP)\s+POLICY|COMMENT\s+ON\s+POLICY|REFERENCES\s+auth\.users)\b/i
const poll = /\bLOOP\b(?:(?!\bEND\s+LOOP\b)[\s\S])*?\bWHEN\s+lock_not_available\b/i

/** Supautils answers DROP TRIGGER and any policy statement, on any table, by locking every table of its lists, sign-in
 * included; a foreign key to auth.users stops sign-ups. The script has to poll for such locks, never queue. */
function locksSignIn(source: string) {
  const sql = source.replace(/^[ \t]*--.*$/gm, '')
  if (/\bDROP\s+TRIGGER\b/i.test(sql)) return true
  const first = sql.search(signInLock)
  const polled = sql.search(poll)
  return first >= 0 && (polled < 0 || polled > first)
}

it('keeps rollbacks from queueing sign-ins: see the rollback section of README.md', () => {
  const found = readdirSync(ops).filter(name => /^rollback-.*\.sql$/.test(name)
    && locksSignIn(readFileSync(new URL(name, ops), 'utf8')))
    .map(name => name.slice('rollback-'.length, -'.sql'.length))
  expect(found.sort()).toEqual([...older, ...measured].sort())
})

it('tells a polled lock from a queued one', () => {
  const polling = (statement: string) => `DO $lock$ BEGIN LOOP BEGIN ${statement} EXIT;
    EXCEPTION WHEN lock_not_available THEN NULL; END; END LOOP; END $lock$;`
  expect(locksSignIn('DROP TRIGGER a ON b;')).toBe(true)
  expect(locksSignIn("DO $$ BEGIN EXECUTE format('DROP TRIGGER a ON %s', b); END $$;")).toBe(true)
  expect(locksSignIn(polling('DROP TRIGGER a ON b;'))).toBe(true)
  expect(locksSignIn('DROP POLICY a ON b;')).toBe(true)
  expect(locksSignIn('CREATE POLICY a ON b;' + polling('DROP POLICY c ON b;'))).toBe(true)
  expect(locksSignIn(polling('DROP POLICY a ON b;') + 'CREATE POLICY c ON b;')).toBe(false)
  expect(locksSignIn('ALTER TABLE a ADD FOREIGN KEY (b) REFERENCES auth.users(id);')).toBe(true)
  expect(locksSignIn('-- never DROP TRIGGER here\nDROP FUNCTION a() CASCADE;')).toBe(false)
})
