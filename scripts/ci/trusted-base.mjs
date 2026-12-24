// Selects the commit that CI gates read their trusted checker, allowlist and baseline from.
// The tested commit is never its own base:
//   pull_request                 -> the PR base commit
//   push                         -> github.event.before, the branch head before this push
//   workflow_dispatch / schedule -> merge-base(origin/dev, HEAD) on a feature branch,
//                                   HEAD^1 when HEAD is already on origin/dev
// Every other case fails the job; nothing falls back to the candidate.
import {execFileSync} from 'node:child_process'
import {appendFileSync} from 'node:fs'
import {pathToFileURL} from 'node:url'

const full = /^[0-9a-f]{40}$/

export function trustedBase({event, pullRequestBase, before, dir = '.', baseBranch = 'dev'}) {
  const git = (...args) => {
    try {
      return execFileSync('git', ['-C', dir, ...args], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim()
    } catch {
      return null
    }
  }
  const commit = ref => git('rev-parse', '--verify', '--quiet', ref + '^{commit}')
  if (event === 'pull_request') {
    if (!full.test(pullRequestBase ?? '')) throw Error('pull_request event without a base commit')
    return {source: 'pull_request base', sha: pullRequestBase}
  }
  const head = commit('HEAD')
  if (!head) throw Error('No tested commit at HEAD')
  if (event === 'push') {
    if (!full.test(before ?? '') || /^0+$/.test(before)) throw Error('push event without a previous branch head')
    if (commit(before) !== before) throw Error(`push before ${before} is not in the repository`)
    return {source: 'push before', sha: before}
  }
  const dev = commit(`refs/remotes/origin/${baseBranch}`)
  if (!dev) throw Error(`origin/${baseBranch} is not fetched`)
  const mergeBase = git('merge-base', dev, head)
  if (!mergeBase) throw Error(`HEAD has no merge-base with origin/${baseBranch}`)
  if (mergeBase !== head) return {source: `merge-base(origin/${baseBranch})`, sha: mergeBase}
  const parent = commit(head + '^1')
  if (!parent) throw Error(`HEAD is on origin/${baseBranch} and has no parent`)
  return {source: `HEAD^1 (HEAD is on origin/${baseBranch})`, sha: parent}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const env = process.env
    const base = trustedBase({event: env.GITHUB_EVENT_NAME, pullRequestBase: env.PR_BASE_SHA, before: env.PUSH_BEFORE, dir: process.argv[2] ?? '.'})
    console.log(`Trusted base: ${base.source} ${base.sha}`)
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `sha=${base.sha}\nsource=${base.source}\n`)
  } catch (error) {
    console.log(`::error::No trusted base: ${error.message}`)
    process.exit(1)
  }
}
