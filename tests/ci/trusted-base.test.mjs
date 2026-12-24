import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {trustedBase} from '../../scripts/ci/trusted-base.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const checker = 'scripts/ci/migration-versions.mjs'
const allowlist = 'scripts/ci/migration-version-allowlist.json'
const script = fileURLToPath(new URL('../../scripts/ci/trusted-base.mjs', import.meta.url))

function repo(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'trusted-base-'))
  t.after(() => rmSync(dir, {recursive: true, force: true}))
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args], {encoding: 'utf8'}).trim()
  git('init', '-q', '-b', 'dev')
  const write = (file, text) => { mkdirSync(path.dirname(path.join(dir, file)), {recursive: true}); writeFileSync(path.join(dir, file), text) }
  const commit = (message, files) => {
    for (const [file, text] of Object.entries(files)) write(file, text)
    git('add', '-A'); git('commit', '-q', '-m', message)
    return git('rev-parse', 'HEAD')
  }
  return {dir, git, commit, publish: () => git('update-ref', 'refs/remotes/origin/dev', 'HEAD')}
}

// The deliberate difference: the candidate allowlists its own duplicate migration version.
function duplicateBranch(t) {
  const r = repo(t)
  const reviewed = r.commit('reviewed checker', {
    [checker]: readFileSync(path.join(root, checker), 'utf8'),
    [allowlist]: JSON.stringify({schema: 1, duplicates: {}}),
    'supabase/migrations/20261201000000_first.sql': 'select 1;\n',
  })
  const candidate = (r2 = r) => r2.commit('duplicate version, self-allowlisted', {
    'supabase/migrations/20261201000000_second.sql': 'select 2;\n',
    [allowlist]: JSON.stringify({schema: 1, duplicates: {20261201000000: [
      'supabase/migrations/20261201000000_first.sql', 'supabase/migrations/20261201000000_second.sql']}}),
  })
  return {r, reviewed, candidate}
}

function runChecker(r, base, head, t) {
  const tree = mkdtempSync(path.join(os.tmpdir(), 'trusted-checkout-'))
  t.after(() => rmSync(tree, {recursive: true, force: true}))
  r.git('worktree', 'add', '-q', '--detach', tree, base)
  return spawnSync(process.execPath, [checker, '--tree', head], {cwd: tree, encoding: 'utf8'})
}

function redGreen(t, r, event, head, inputs) {
  const old = runChecker(r, head, head, t)
  assert.equal(old.status, 0, 'red: the tested commit as its own base hides the duplicate version')
  const base = trustedBase({event, dir: r.dir, ...inputs})
  assert.notEqual(base.sha, head)
  const now = runChecker(r, base.sha, head, t)
  assert.equal(now.status, 1, 'green: the trusted base reports the duplicate version')
  assert.match(now.stderr, /Migration version 20261201000000 conflicts/)
  return base
}

test('pull_request uses the PR base', () => {
  const base = 'a'.repeat(40)
  assert.deepEqual(trustedBase({event: 'pull_request', pullRequestBase: base}), {source: 'pull_request base', sha: base})
})

test('pull_request without a base fails', () => {
  assert.throws(() => trustedBase({event: 'pull_request', pullRequestBase: ''}), /without a base commit/)
})

test('push uses the branch head before the push and catches a self-allowlisted duplicate', t => {
  const {r, reviewed, candidate} = duplicateBranch(t)
  const head = candidate()
  const base = redGreen(t, r, 'push', head, {before: reviewed})
  assert.deepEqual(base, {source: 'push before', sha: reviewed})
})

test('push of a new branch (all-zero before) fails', t => {
  const {r} = duplicateBranch(t)
  assert.throws(() => trustedBase({event: 'push', before: '0'.repeat(40), dir: r.dir}), /without a previous branch head/)
  assert.throws(() => trustedBase({event: 'push', before: '', dir: r.dir}), /without a previous branch head/)
})

test('push whose before is not in the repository fails', t => {
  const {r} = duplicateBranch(t)
  assert.throws(() => trustedBase({event: 'push', before: 'b'.repeat(40), dir: r.dir}), /is not in the repository/)
})

for (const event of ['workflow_dispatch', 'schedule']) {
  test(`${event} on a feature branch uses merge-base(origin/dev) and catches a self-allowlisted duplicate`, t => {
    const {r, reviewed, candidate} = duplicateBranch(t)
    r.publish()
    r.git('switch', '-q', '-c', 'feature')
    const head = candidate()
    const base = redGreen(t, r, event, head, {})
    assert.deepEqual(base, {source: 'merge-base(origin/dev)', sha: reviewed})
  })

  test(`${event} on the dev head uses HEAD^1 and catches a self-allowlisted duplicate`, t => {
    const {r, reviewed, candidate} = duplicateBranch(t)
    const head = candidate()
    r.publish()
    const base = redGreen(t, r, event, head, {})
    assert.deepEqual(base, {source: 'HEAD^1 (HEAD is on origin/dev)', sha: reviewed})
  })
}

test('workflow_dispatch without a fetched origin/dev fails', t => {
  const r = repo(t)
  r.commit('only', {a: '1'})
  assert.throws(() => trustedBase({event: 'workflow_dispatch', dir: r.dir}), /origin\/dev is not fetched/)
})

test('workflow_dispatch with no merge-base fails', t => {
  const r = repo(t)
  r.commit('dev', {a: '1'})
  r.publish()
  r.git('switch', '-q', '--orphan', 'unrelated')
  r.commit('unrelated', {b: '1'})
  assert.throws(() => trustedBase({event: 'workflow_dispatch', dir: r.dir}), /no merge-base/)
})

test('workflow_dispatch on a parentless dev head fails', t => {
  const r = repo(t)
  r.commit('root', {a: '1'})
  r.publish()
  assert.throws(() => trustedBase({event: 'workflow_dispatch', dir: r.dir}), /has no parent/)
})

test('the command logs the source and sha and fails loudly without a base', t => {
  const {r, reviewed, candidate} = duplicateBranch(t)
  candidate()
  const output = path.join(r.dir, 'github-output')
  const ok = spawnSync(process.execPath, [script, r.dir], {encoding: 'utf8',
    env: {...process.env, GITHUB_EVENT_NAME: 'push', PUSH_BEFORE: reviewed, GITHUB_OUTPUT: output}})
  assert.equal(ok.status, 0)
  assert.equal(ok.stdout.trim(), `Trusted base: push before ${reviewed}`)
  assert.equal(readFileSync(output, 'utf8'), `sha=${reviewed}\nsource=push before\n`)
  const bad = spawnSync(process.execPath, [script, r.dir], {encoding: 'utf8',
    env: {...process.env, GITHUB_EVENT_NAME: 'push', PUSH_BEFORE: '0'.repeat(40), GITHUB_OUTPUT: output}})
  assert.equal(bad.status, 1)
  assert.match(bad.stdout, /::error::No trusted base: push event without a previous branch head/)
})
