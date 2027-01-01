// One file that installs, upgrades or restores a server without internet access: both sources, the Supabase template, every
// image, the functions' npm packages, Node and pnpm. docs/self-hosting-linux.md, "Install without internet access".
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, parseEnv } from 'node:util'
import { loadExtension } from './setup-extension.mjs'
import { filesImage } from './setup-files.mjs'
import { inboxImage } from './setup-linux-stack.mjs'
import { command, toolImage } from './setup-session.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const { values } = parseArgs({ options: { template: { type: 'string' }, 'stack-dir': { type: 'string' }, extension: { type: 'string' }, to: { type: 'string' } } })
if (!values.template || !values['stack-dir'] || !values.to) {
  throw Error('Usage: pnpm run package:linux --template <Supabase docker directory> --stack-dir <installed test server> [--extension <checkout>] --to <directory>')
}
const template = path.resolve(values.template), stack = path.resolve(values['stack-dir']), to = path.resolve(values.to)
// A stack has the same layout, with keys and messages in it.
for (const name of ['.env', 'docker-compose.gugu.yml', 'volumes/db/data']) if (existsSync(path.join(template, name))) throw Error(`${template} is an installation, not the untouched template: it has ${name}`)
const composeFile = readFileSync(path.join(template, 'docker-compose.yml'), 'utf8')
// The first setup turns on a few settings of its copy, so the images tell whether it is the same release.
const release = text => text.match(/^\s+image: .*$/gm).join()
if (release(composeFile) !== release(readFileSync(path.join(stack, 'docker-compose.yml'), 'utf8'))) throw Error('The test server was made from another template')
const compose = ['compose', '--env-file', '.env', '-f', 'docker-compose.yml', '-f', 'docker-compose.gugu.yml']
// The test server may send real mail. A new one starts with the local inbox.
const images = [...new Set([inboxImage, ...(await command('docker', [...compose, 'config', '--images'], { cwd: stack })).split('\n').filter(Boolean)])].sort()
if (!images.includes(filesImage(root))) throw Error('The test server was installed from another backend source. Run setup:linux on it from this one first.')
const settings = parseEnv(readFileSync(path.join(stack, '.env'), 'utf8'))
const extension = await loadExtension(values.extension, root)

const commit = async checkout => {
  if ((await command('git', ['status', '--porcelain'], { cwd: checkout })).trim()) throw Error(checkout + ' has uncommitted changes')
  return (await command('git', ['rev-parse', 'HEAD'], { cwd: checkout })).trim()
}
const sources = { backend: root, ...values.extension && { extension: path.resolve(values.extension) } }
// Only what setup, backup and restore read. The sources come without tests, other documents and Git history.
const files = {
  backend: ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md',
    ...['setup-linux', 'backup-linux', 'restore-linux', 'setup-linux-stack', 'setup-common', 'setup-extension', 'setup-files', 'setup-studio', 'setup-session',
      'offline-package', 'files-login', 'foundation'].map(name => `scripts/${name}.mjs`), 'scripts/log-retention.sh',
    'supabase/config.toml', 'supabase/migrations', 'supabase/functions', 'packages/files-core', 'services/files', 'ops/auth-audit-retention-index.sql',
    ...['self-hosting-linux', 'auth-audit-retention', 'file-transfer-budgets', 'files-service'].map(name => `docs/${name}.md`)],
  extension: extension?.files,
}
const manifest = { images, commits: {}, clientVersion: await releasedClientVersion() }
for (const [name, checkout] of Object.entries(sources)) manifest.commits[name] = await commit(checkout)
// The same question the customer's setup will ask: do these two sources belong together?
await extension?.check({ settings, publicUrl: settings.SUPABASE_PUBLIC_URL, source: root, commit: manifest.commits.backend })
const name = `gugu-linux-${process.arch}-${manifest.commits.backend.slice(0, 8)}`
const file = path.join(to, name + '.tar'), staging = path.join(to, name)
for (const target of [file, staging]) if (existsSync(target)) throw Error(target + ' exists')
mkdirSync(staging, { recursive: true })
try {
  console.log('Copying the sources and their dependencies.')
  for (const [name, checkout] of Object.entries(sources)) {
    mkdirSync(path.join(staging, name))
    // Committed files only. Git refuses a name that is not there.
    await command('bash', ['-o', 'pipefail', '-c', 'git archive HEAD -- "${@:2}" | tar -x -C "$1"', 'copy', path.join(staging, name), ...files[name]], { cwd: checkout })
    if (existsSync(path.join(staging, name, 'pnpm-lock.yaml'))) await command('pnpm', ['install', '--prod', '--frozen-lockfile', '--ignore-scripts', '--config.package-import-method=copy'], { cwd: path.join(staging, name) })
  }
  cpSync(template, path.join(staging, 'supabase-docker'), { recursive: true, verbatimSymlinks: true })

  const bin = path.join(staging, 'tools/bin')
  mkdirSync(bin, { recursive: true })
  cpSync(process.execPath, path.join(bin, 'node'))
  const pnpm = process.env.npm_execpath
  if (!pnpm?.endsWith('.cjs')) throw Error('Run this with pnpm installed as an npm package: pnpm run package:linux')
  cpSync(path.resolve(path.dirname(pnpm), '..'), path.join(staging, 'tools/pnpm'), { recursive: true, dereference: true })
  writeFileSync(path.join(bin, 'pnpm'), '#!/bin/sh\nhere=$(dirname "$(readlink -f "$0")")\nexec "$here/node" "$here/../pnpm/bin/pnpm.cjs" "$@"\n')
  chmodSync(path.join(bin, 'pnpm'), 0o755)

  console.log("Fetching the functions' npm packages.")
  await denoCache(path.join(staging, 'deno-cache.tar.gz'))
  if (!(await command('docker', ['image', 'ls', '-q', inboxImage])).trim()) await command('docker', ['pull', '-q', inboxImage])
  console.log(`Saving ${images.length} images.`)
  await command('docker', ['save', '-o', path.join(staging, 'images.tar'), ...images])
  writeFileSync(path.join(staging, 'gugu-package.json'), JSON.stringify(manifest, null, 2) + '\n')
  writeFileSync(path.join(staging, 'README.txt'), 'Install, upgrade and restore: "Install without internet access" in backend/docs/self-hosting-linux.md\n')
  await command('tar', ['--owner=0', '--group=0', '-C', to, '-cf', file + '.part', name])
  renameSync(file + '.part', file)
} finally {
  rmSync(staging, { recursive: true, force: true })
  rmSync(file + '.part', { force: true })
}
const hash = createHash('sha256')
for await (const chunk of createReadStream(file)) hash.update(chunk)
writeFileSync(file + '.sha256', `${hash.digest('hex')}  ${path.basename(file)}\n`)
console.log('Package: ' + file)

/**
 * The newest stable client release, which is what a server installed from this package supports: its clients update no
 * further (public.capabilities().max_client_version). A package that cannot tell is not made.
 */
async function releasedClientVersion() {
  const url = (process.env.GUGU_DOWNLOAD_BASE_URL || 'https://download.gugu.nextmind.space') + '/releases/latest.json'
  const refused = why => new Error(`No package was made: could not read the released client version from ${url}: ${why}`)
  let body
  try {
    const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(30_000) })
    if (!response.ok) throw Error('HTTP ' + response.status)
    body = await response.json()
  } catch (error) {
    throw refused(error.cause?.message ?? error.message)
  }
  if (typeof body?.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(body.version)) throw refused('it names no version')
  return body.version
}

/**
 * What the functions load from npm and JSR, fetched by the runtime that will run them. Each function is started as a server
 * starts it, because the runtime also asks for packages no source names. Then all of them start again without a network.
 */
async function denoCache(target) {
  const work = path.join(staging, 'fetch'), functions = path.join(work, 'functions')
  cpSync(path.join(template, 'volumes/functions'), functions, { recursive: true })
  cpSync(path.join(root, 'supabase/functions'), functions, { recursive: true })
  for (const name of extension ? [...extension.functions.names, '_shared'] : []) {
    const from = path.join(extension.functions.directory, name)
    if (existsSync(from)) cpSync(from, path.join(functions, name), { recursive: true })
  }
  // An import() inside a function runs too late for its start to fetch it.
  const wanted = new Set()
  for (const entry of readdirSync(functions, { recursive: true })) {
    if (!/\.(ts|js|mjs)$/.test(entry)) continue
    for (const [, name] of readFileSync(path.join(functions, entry), 'utf8').matchAll(/(?:from|import)\s*\(?\s*['"]((?:npm|jsr|https):[^'"]+)['"]/g)) wanted.add(name)
  }
  for (const name of ['main', 'gugu-packages']) mkdirSync(path.join(functions, name), { recursive: true })
  writeFileSync(path.join(functions, 'gugu-packages/index.ts'), `const names = [${[...wanted].map(name => `() => import(${JSON.stringify(name)})`).join(', ')}]
    Deno.serve(async () => { await Promise.all(names.map(load => load())); return new Response('fetched') })`)
  const names = readdirSync(functions).filter(name => name !== 'main' && existsSync(path.join(functions, name, 'index.ts')))
  writeFileSync(path.join(functions, 'main/index.ts'), `const envVars = [['SUPABASE_URL', 'http://127.0.0.1'], ['SUPABASE_ANON_KEY', 'none'], ['SUPABASE_SERVICE_ROLE_KEY', 'none']]
    const start = async (name, incoming) => {
      try {
        const worker = await EdgeRuntime.userWorkers.create({ servicePath: '/home/deno/functions/' + name, memoryLimitMb: 256, workerTimeoutMs: 100000,
          noModuleCache: false, importMapPath: '/home/deno/functions/deno.jsonc', envVars })
        const request = new Request('http://127.0.0.1/' + name)
        EdgeRuntime.applySupabaseTag(incoming, request)
        const answer = await worker.fetch(request)
        const text = await answer.text()
        return name === 'gugu-packages' && text !== 'fetched' ? 'not fetched: ' + text : ''
      } catch (error) { return String(error) }
    }
    Deno.serve(async request => { const said = {}; for (const name of ${JSON.stringify(names)}) said[name] = await start(name, request); return new Response(JSON.stringify(said)) })`)

  const volume = 'gugu-package-' + process.pid, image = toolImage(composeFile)
  /** Starts every function and returns what kept each from answering; '' if nothing did. */
  const startAll = async network => {
    await command('docker', ['run', '-d', '--name', volume, '--network', network, '-v', functions + ':/home/deno/functions:ro', '-v', volume + ':/root/.cache/deno', image, 'start', '--main-service', '/home/deno/functions/main'])
    let said
    for (let n = 0; n < 60 && !said; n++) {
      await new Promise(resolve => setTimeout(resolve, 2000))
      // From inside: the container needs no published port.
      said = (await command('docker', ['exec', volume, 'bash', '-c', "exec 3<>/dev/tcp/127.0.0.1/9000 && printf 'GET / HTTP/1.0\\r\\nHost: x\\r\\n\\r\\n' >&3 && timeout 200 cat <&3"]).catch(() => '')).split('\r\n\r\n')[1]
    }
    await command('docker', ['rm', '-f', volume])
    if (!said) throw Error('The function runtime gave no answer')
    return JSON.parse(said)
  }
  try {
    const online = await startAll('bridge'), offline = await startAll('none')
    // Some functions refuse to start without this server's settings. That is the same with and without a network.
    const failed = names.filter(name => offline[name] && (name === 'gugu-packages' || !online[name] || /create the graph/.test(online[name] + offline[name])))
    if (failed.length) throw Error('These functions would not start without a network:\n' + failed.map(name => `  ${name}: ${offline[name] || online[name]}`).join('\n'))
    console.log(`  ${names.length - 1} functions start without a network.`)
    for (const name of names) if (offline[name]) console.log(`  ${name} needs a server's settings: ${offline[name].slice(0, 200)}`)
    await command('bash', ['-o', 'pipefail', '-c', 'docker run --rm --network none --entrypoint tar -v "$1":/cache:ro "$2" -C /cache -czf - . > "$3"', 'cache', volume, image, target])
  } finally {
    await command('docker', ['rm', '-f', volume]).catch(() => {})
    await command('docker', ['volume', 'rm', volume]).catch(() => {})
    rmSync(work, { recursive: true, force: true })
  }
}
