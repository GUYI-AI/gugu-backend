import assert from 'node:assert/strict'
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {parse} from 'yaml'
import {check, chosenRunner, expressionChoices} from '../../scripts/ci/runner-labels.mjs'

const workflows = fileURLToPath(new URL('../../.github/workflows', import.meta.url))
const shared = `\${{ github.repository == 'GUYI-AI/gugu-backend' && vars.SB_CI_RUNNER != 'hosted' && (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) && fromJSON('["self-hosted","gugu-supabase-ci"]') || 'ubuntu-24.04' }}`
// Before forks were routed: a fork's own push took the self-hosted label it does not have.
const unguarded = `\${{ (vars.SB_CI_RUNNER == 'hosted' || (github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name != github.repository)) && 'ubuntu-24.04' || fromJSON('["self-hosted","gugu-supabase-ci"]') }}`

function run(t, text) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'runner-labels-'))
  t.after(() => rmSync(dir, {recursive: true, force: true}))
  writeFileSync(path.join(dir, 'ci.yml'), text)
  return check(dir)
}
const job = (t, runsOn) => run(t, `on: push\njobs:\n  a:\n    runs-on: ${runsOn}\n    steps: []\n`)

test('the repository workflows run on the community label or a hosted runner only', () => {
  assert.deepEqual(check(workflows), [])
})

test('the shared expression chooses between the hosted runner and the community label', () => {
  assert.deepEqual(expressionChoices(shared), [['self-hosted', 'gugu-supabase-ci'], 'ubuntu-24.04'])
})

test('accepts the community label, a hosted runner, the shared expression and a local reusable workflow', t => {
  for (const runsOn of ['ubuntu-24.04', 'ubuntu-24.04 # hosted', `"${shared.replaceAll('"', '\\"')}"`, shared]) {
    assert.deepEqual(job(t, runsOn), [], runsOn)
  }
  assert.deepEqual(run(t, 'on: push\njobs:\n  a:\n    uses: ./.github/workflows/other.yml\n'), [])
})

const community = ['self-hosted', 'gugu-supabase-ci']
const official = {github: {repository: 'GUYI-AI/gugu-backend', event_name: 'push'}, vars: {}}
const fork = {github: {repository: 'someone/gugu-backend', event_name: 'push'}, vars: {}}
const pullRequest = (repository, head) => ({github: {repository, event_name: 'pull_request', event: {pull_request: {head: {repo: {full_name: head}}}}}, vars: {}})

test('the shared expression takes the self-hosted label only in the official repository', () => {
  assert.deepEqual(chosenRunner(shared, official), community)
  assert.deepEqual(chosenRunner(shared, pullRequest('GUYI-AI/gugu-backend', 'GUYI-AI/gugu-backend')), community)
  assert.equal(chosenRunner(shared, {...official, vars: {SB_CI_RUNNER: 'hosted'}}), 'ubuntu-24.04')
  assert.equal(chosenRunner(shared, pullRequest('GUYI-AI/gugu-backend', 'someone/gugu-backend')), 'ubuntu-24.04')
  assert.equal(chosenRunner(shared, fork), 'ubuntu-24.04')
  assert.equal(chosenRunner(shared, pullRequest('someone/gugu-backend', 'someone/gugu-backend')), 'ubuntu-24.04')
  assert.equal(chosenRunner(shared, pullRequest('someone/gugu-backend', 'GUYI-AI/gugu-backend')), 'ubuntu-24.04')
})

test('refuses a job that would wait in a fork for the self-hosted label', t => {
  const waits = where => [`ci.yml jobs.a: ${where} would wait for gugu-supabase-ci, which only GUYI-AI/gugu-backend has`]
  assert.deepEqual(job(t, unguarded), waits("a fork's own push"))
  for (const runsOn of ['[self-hosted, gugu-supabase-ci]', `["self-hosted", "gugu-supabase-ci"]`]) assert.deepEqual(job(t, runsOn), waits("a fork's own push"), runsOn)
  assert.deepEqual(job(t, `\${{ github.repository == 'GUYI-AI/gugu-backend' && fromJSON('["self-hosted","gugu-supabase-ci"]') || 'ubuntu-24.04' }}`), waits('a pull request from another repository'))
})

test('refuses organization runners and a bare self-hosted', t => {
  assert.deepEqual(job(t, '[self-hosted, macOS, ARM64, other-repo-ci]'), ['ci.yml jobs.a: label not allowed: macOS, ARM64, other-repo-ci'])
  assert.deepEqual(job(t, 'self-hosted'), ['ci.yml jobs.a: self-hosted without gugu-supabase-ci'])
  assert.deepEqual(job(t, `\${{ vars.X == 'hosted' && 'ubuntu-24.04' || 'gugu-ci' }}`), ['ci.yml jobs.a: label not allowed: gugu-ci'])
  assert.deepEqual(job(t, `\${{ fromJSON('["self-hosted","other-repo-ci"]') }}`), ['ci.yml jobs.a: label not allowed: other-repo-ci'])
})

// The review of #728 bypassed the first, line-based check with each of these.
test('reads the job however the YAML is written', t => {
  const organization = ['ci.yml jobs.a: label not allowed: other-repo-ci']
  assert.deepEqual(run(t, 'on: push\njobs:\n  a:\n    "runs-on": [self-hosted, other-repo-ci]\n    steps: []\n'), organization)
  assert.deepEqual(run(t, 'on: push\njobs:\n  a:\n    runs-on : [self-hosted, other-repo-ci]\n    steps: []\n'), organization)
  assert.deepEqual(run(t, 'on: push\njobs:\n  a: {runs-on: [self-hosted, other-repo-ci], steps: []}\n'), organization)
  assert.deepEqual(run(t, 'on: push\nx: &labels [self-hosted, other-repo-ci]\njobs:\n  a:\n    runs-on: *labels\n    steps: []\n'), organization)
  assert.deepEqual(run(t, 'on: push\njobs:\n  a:\n    runs-on:\n      - self-hosted\n      - other-repo-ci\n    steps: []\n'), organization)
})

test('refuses a label taken from a context, whatever the expression around it', t => {
  assert.deepEqual(job(t, `\${{ vars.X == 'y' && 'ubuntu-24.04' || vars.ORG_LABEL }}`), ['ci.yml jobs.a: runs-on takes vars.ORG_LABEL outside a comparison'])
  assert.deepEqual(job(t, '${{ github.event.pull_request.title }}'), ['ci.yml jobs.a: runs-on takes github.event.pull_request.title outside a comparison'])
  assert.deepEqual(job(t, '${{ matrix.os }}'), ['ci.yml jobs.a: runs-on takes matrix.os outside a comparison'])
  assert.deepEqual(job(t, '${{ fromJSON(vars.LABELS) }}'), ['ci.yml jobs.a: runs-on expression calls fromJSON: only fromJSON of a literal'])
  assert.deepEqual(job(t, `\${{ format('{0}', 'gugu-ci') }}`), ['ci.yml jobs.a: runs-on expression calls format: only fromJSON of a literal'])
  assert.deepEqual(job(t, `"x-\${{ 'ubuntu-24.04' }}"`), ['ci.yml jobs.a: runs-on mixes text and an expression'])
  assert.deepEqual(job(t, `[self-hosted, "\${{ vars.ORG_LABEL }}"]`), ['ci.yml jobs.a: runs-on list holds an expression'])
})

test('refuses a runner group, a missing runs-on and a reusable workflow from elsewhere', t => {
  assert.deepEqual(job(t, '{group: org-runners}'), ['ci.yml jobs.a: runs-on is not a label, a label list or an expression'])
  assert.deepEqual(run(t, 'on: push\njobs:\n  a:\n    steps: []\n'), ['ci.yml jobs.a: runs-on is not a label, a label list or an expression'])
  assert.deepEqual(run(t, 'on: push\njobs:\n  a:\n    uses: other-org/repo/.github/workflows/build.yml@main\n'), ['ci.yml jobs.a: calls a workflow outside this repository: other-org/repo/.github/workflows/build.yml@main'])
  assert.match(run(t, 'on: push\njobs:\n  a: {runs-on: ubuntu-24.04}\n  a: {runs-on: ubuntu-24.04}\n').join(), /^ci\.yml: Map keys must be unique/)
})

// Events anyone can cause (an issue, a discussion, a fork, a star) or that act on an outside pull request run the
// default branch's file with the repository's secrets; only the listed triggers are admitted.
// `secrets: inherit` hands every secret to a reusable workflow.
test('admits only push, pull_request, workflow_dispatch, schedule and workflow_call, in any form', t => {
  const steps = 'jobs:\n  a:\n    runs-on: ubuntu-24.04\n    steps: []\n'
  for (const trigger of ['pull_request_target', 'workflow_run', 'issue_comment', 'issues', 'discussion', 'discussion_comment', 'fork', 'watch']) {
    const refused = [`ci.yml: trigger not allowed: ${trigger}`]
    assert.deepEqual(run(t, `on: ${trigger}\n${steps}`), refused, trigger)
    assert.deepEqual(run(t, `on: [push, ${trigger}]\n${steps}`), refused, trigger)
    assert.deepEqual(run(t, `on:\n  push:\n  ${trigger}:\n    types: [created]\n${steps}`), refused, trigger)
    assert.deepEqual(run(t, `"on": {${trigger}: {}}\n${steps}`), refused, trigger)
  }
  assert.deepEqual(run(t, `on: {pull_request: {}, push: {branches: [dev]}, workflow_dispatch: {}, schedule: [{cron: '7 * * * *'}], workflow_call: {}}\n${steps}`), [])
  assert.deepEqual(run(t, `on: [issues, watch]\n${steps}`), ['ci.yml: trigger not allowed: issues, watch'])
  assert.deepEqual(run(t, `jobs:\n  a:\n    runs-on: ubuntu-24.04\n    steps: []\n`), ['ci.yml: no on'])
})

test('refuses handing every secret to a reusable workflow', t => {
  assert.deepEqual(run(t, 'on: push\njobs:\n  a:\n    uses: ./.github/workflows/other.yml\n    secrets: inherit\n'), ['ci.yml jobs.a: secrets: inherit'])
  assert.deepEqual(run(t, 'on: push\njobs:\n  a:\n    uses: ./.github/workflows/other.yml\n    secrets: {TOKEN: "${{ secrets.TOKEN }}"}\n'), [])
})

test('the dispatch credential is read only inside the source-sync environment', () => {
  const notify = parse(readFileSync(path.join(workflows, 'source-sync-notify.yml'), 'utf8'))
  assert.deepEqual(Object.keys(notify.on), ['push'])
  assert.deepEqual(notify.on.push.branches, ['dev', 'main'])
  assert.equal(notify.jobs.notify.environment, 'source-sync')
})
