// Every job of this repository runs on its own self-hosted label or on a GitHub-hosted runner, never on an
// organization runner: those also run private repositories' jobs. Parses each workflow in .github/workflows and
// checks every job. `runs-on` is one label, a list of labels, or one expression that chooses between them; in an
// expression, a context or a literal may only be compared, and only fromJSON of a literal is called.
// A job that calls a reusable workflow must call one in this repository (that file is checked too).
// Anything else fails: a runner group, an unreadable expression, a label taken from a context.
// The self-hosted label exists only in the official repository. A job that can take it must take a hosted runner in a
// fork's own run and in a pull request from another repository: there no runner carries the label, and the job would
// wait for one until GitHub drops it a day later.
// Once the repository is public, nothing an outsider does may reach a secret. So a workflow is triggered only by the
// events listed in allowedTriggers, and no job may pass `secrets: inherit`.
import {readdirSync, readFileSync} from 'node:fs'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {parseDocument} from 'yaml'

export const hosted = 'ubuntu-24.04'
export const community = 'gugu-supabase-ci'
// Every other event either can be caused by anyone (an issue, a discussion, a fork, a star) or acts on an outside pull
// request, and runs the default branch's file with the repository's secrets. A new trigger is admitted here first.
export const allowedTriggers = ['push', 'pull_request', 'workflow_dispatch', 'schedule', 'workflow_call']

export function checkTriggers(on) {
  const names = typeof on === 'string' ? [on] : Array.isArray(on) ? on
    : on !== null && typeof on === 'object' ? Object.keys(on) : null
  if (!names) throw Error('no on')
  const refused = names.filter(name => !allowedTriggers.includes(name))
  if (refused.length) throw Error(`trigger not allowed: ${refused.join(', ')}`)
}

// One runner choice: a single label, or the list of labels a runner must all carry.
function choice(labels) {
  const list = typeof labels === 'string' ? [labels] : labels
  if (!Array.isArray(list) || !list.length || list.some(label => typeof label !== 'string')) throw Error('runs-on names no label list')
  if (list.length === 1 && list[0] === hosted) return
  const other = list.filter(label => label !== 'self-hosted' && label !== community)
  if (other.length) throw Error(`label not allowed: ${other.join(', ')}`)
  // `self-hosted` alone matches any runner a group admits, organization runners included.
  if (!list.includes(community)) throw Error(`self-hosted without ${community}`)
}

const token = /\s*(?:('(?:[^']|'')*')|(==|!=|&&|\|\||!|\(|\)|,)|([A-Za-z_][\w-]*(?:\.[\w-]+|\.\*|\[[^\]]*\])*)|(-?\d+(?:\.\d+)?))/y

function tokens(expression) {
  const found = []
  token.lastIndex = 0
  while (token.lastIndex < expression.length) {
    const start = token.lastIndex
    const match = token.exec(expression)
    if (!match) {
      if (!expression.slice(start).trim()) break
      throw Error('runs-on expression cannot be read')
    }
    const [, string, operator, name, number] = match
    found.push(string !== undefined ? {kind: 'string', value: string.slice(1, -1).replaceAll("''", "'")}
      : operator !== undefined ? {kind: 'operator', value: operator}
        : name !== undefined ? {kind: 'name', value: name}
          : {kind: 'number', value: number})
  }
  return found
}

export function expressionChoices(value) {
  const match = /^\$\{\{([\s\S]*)\}\}$/.exec(value.trim())
  if (!match || match[1].includes('${{')) throw Error('runs-on mixes text and an expression')
  const list = tokens(match[1])
  const compared = index => ['==', '!='].includes(list[index - 1]?.value) || ['==', '!='].includes(list[index + 1]?.value)
  const choices = []
  for (let index = 0; index < list.length; index++) {
    const item = list[index]
    if (item.kind === 'operator') continue
    if (item.kind === 'name' && list[index + 1]?.value === '(') {
      if (item.value !== 'fromJSON' || list[index + 2]?.kind !== 'string' || list[index + 3]?.value !== ')') {
        throw Error(`runs-on expression calls ${item.value}: only fromJSON of a literal`)
      }
      let parsed
      try { parsed = JSON.parse(list[index + 2].value) } catch { throw Error('runs-on fromJSON literal is not JSON') }
      choices.push(parsed)
      index += 3
      continue
    }
    if (compared(index)) continue
    if (item.kind === 'string') choices.push(item.value)
    else throw Error(`runs-on takes ${item.value} outside a comparison`)
  }
  if (!choices.length) throw Error('runs-on expression names no label')
  return choices
}

// Evaluates a runs-on expression the way GitHub does for the parts expressionChoices admits: && and || return an
// operand, ! negates, == and != compare strings case-insensitively, and an unset value reads as ''.
export function chosenRunner(value, context) {
  const list = tokens(/^\$\{\{([\s\S]*)\}\}$/.exec(value.trim())[1])
  let at = 0
  const peek = () => list[at]?.value
  const truthy = operand => Array.isArray(operand) || (operand !== '' && operand !== 0 && operand !== false && operand !== null)
  const primary = () => {
    const item = list[at++]
    if (item?.value === '(') {
      const inner = or()
      if (list[at++]?.value !== ')') throw Error('runs-on expression cannot be read')
      return inner
    }
    if (item?.kind === 'name' && item.value === 'fromJSON') {
      const literal = list[at + 1]
      at += 3
      return JSON.parse(literal.value)
    }
    if (item?.kind === 'name') return item.value.split('.').reduce((found, key) => found?.[key], context) ?? ''
    if (item?.kind === 'string' || item?.kind === 'number') return item.value
    throw Error('runs-on expression cannot be read')
  }
  const comparison = () => {
    const left = primary()
    if (peek() !== '==' && peek() !== '!=') return left
    const equal = list[at++].value === '=='
    const right = primary()
    return (String(left).toLowerCase() === String(right).toLowerCase()) === equal
  }
  const not = () => {
    if (peek() !== '!') return comparison()
    at++
    return !truthy(not())
  }
  const and = () => {
    let left = not()
    while (peek() === '&&') { at++; const right = not(); left = truthy(left) ? right : left }
    return left
  }
  const or = () => {
    let left = and()
    while (peek() === '||') { at++; const right = and(); left = truthy(left) ? left : right }
    return left
  }
  const result = or()
  if (at !== list.length) throw Error('runs-on expression cannot be read')
  return result
}

const outside = {
  'a fork\'s own push': {github: {repository: 'someone/gugu-backend', event_name: 'push'}, vars: {}},
  'a fork\'s own pull request': {github: {repository: 'someone/gugu-backend', event_name: 'pull_request',
    event: {pull_request: {head: {repo: {full_name: 'someone/gugu-backend'}}}}}, vars: {}},
  'a pull request from another repository': {github: {repository: 'GUYI-AI/gugu-backend', event_name: 'pull_request',
    event: {pull_request: {head: {repo: {full_name: 'someone/gugu-backend'}}}}}, vars: {}},
}

function takesCommunity(labels) {
  return (typeof labels === 'string' ? [labels] : labels).includes(community)
}

export function checkJob(job) {
  if (job === null || typeof job !== 'object' || Array.isArray(job)) throw Error('job is not a mapping')
  if (job.secrets === 'inherit') throw Error('secrets: inherit')
  if ('uses' in job) {
    if (typeof job.uses !== 'string' || !job.uses.startsWith('./.github/workflows/')) throw Error(`calls a workflow outside this repository: ${job.uses}`)
    return
  }
  const runsOn = job['runs-on']
  if (typeof runsOn === 'string' && runsOn.includes('${{')) {
    const choices = expressionChoices(runsOn)
    for (const labels of choices) choice(labels)
    if (!choices.some(takesCommunity)) return
    for (const [where, context] of Object.entries(outside)) {
      if (takesCommunity(chosenRunner(runsOn, context))) throw Error(`${where} would wait for ${community}, which only GUYI-AI/gugu-backend has`)
    }
  } else if (typeof runsOn === 'string' || Array.isArray(runsOn)) {
    if (Array.isArray(runsOn) && runsOn.some(label => typeof label === 'string' && label.includes('${{'))) throw Error('runs-on list holds an expression')
    choice(runsOn)
    if (takesCommunity(runsOn)) throw Error(`a fork's own push would wait for ${community}, which only GUYI-AI/gugu-backend has`)
  } else {
    throw Error('runs-on is not a label, a label list or an expression')
  }
}

export function check(dir) {
  const problems = []
  for (const file of readdirSync(dir).filter(name => /\.ya?ml$/.test(name)).sort()) {
    const document = parseDocument(readFileSync(path.join(dir, file), 'utf8'), {merge: true, uniqueKeys: true})
    if (document.errors.length) {
      problems.push(`${file}: ${document.errors[0].message}`)
      continue
    }
    const workflow = document.toJS()
    try {
      checkTriggers(workflow?.on)
    } catch (error) {
      problems.push(`${file}: ${error.message}`)
    }
    const jobs = workflow?.jobs
    if (jobs === null || typeof jobs !== 'object' || Array.isArray(jobs)) {
      problems.push(`${file}: no jobs mapping`)
      continue
    }
    for (const [name, job] of Object.entries(jobs)) {
      try {
        checkJob(job)
      } catch (error) {
        problems.push(`${file} jobs.${name}: ${error.message}`)
      }
    }
  }
  return problems
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const problems = check(process.argv[2] ?? '.github/workflows')
  for (const problem of problems) console.error(problem)
  if (problems.length) {
    console.error(`Jobs run on ${hosted} or on self-hosted ${community} only: organization runners also run private repositories' jobs.`)
    console.error(`A job that can take ${community} takes ${hosted} in a fork's own runs and for a pull request from another repository.`)
    console.error(`Triggers are ${allowedTriggers.join(', ')} only, and no secrets: inherit: anything else can hand secrets to outsiders.`)
    process.exit(1)
  }
}
