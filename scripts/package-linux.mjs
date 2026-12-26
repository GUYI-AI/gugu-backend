// One file that installs, upgrades or restores a server without internet access: both sources, the Supabase template, every
// image, the functions' npm packages, Node and pnpm. docs/self-hosting-linux.md, "Install without internet access".
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, parseEnv } from 'node:util'
import { loadExtension } from './setup-extension.mjs'
import { filesImage } from './setup-files.mjs'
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
const images = [...new Set((await command('docker', [...compose, 'config', '--images'], { cwd: stack })).split('\n').filter(Boolean))].sort()
if (!images.includes(filesImage(root))) throw Error('The test server was installed from another backend source. Run setup:linux on it from this one first.')
// The same question the customer's setup will ask: do these two sources belong together?
const settings = parseEnv(readFileSync(path.join(stack, '.env'), 'utf8'))
await (await loadExtension(values.extension, root))?.check({ settings, publicUrl: settings.SUPABASE_PUBLIC_URL, source: root })

const commit = async checkout => {
  if ((await command('git', ['status', '--porcelain'], { cwd: checkout })).trim()) throw Error(checkout + ' has uncommitted changes')
  return (await command('git', ['rev-parse', 'HEAD'], { cwd: checkout })).trim()
}
const sources = { backend: root, ...values.extension && { extension: path.resolve(values.extension) } }
const manifest = { images, commits: {} }
for (const [name, checkout] of Object.entries(sources)) manifest.commits[name] = await commit(checkout)
const name = `gugu-linux-${process.arch}-${manifest.commits.backend.slice(0, 8)}`
const file = path.join(to, name + '.tar'), staging = path.join(to, name)
for (const target of [file, staging]) if (existsSync(target)) throw Error(target + ' exists')
mkdirSync(staging, { recursive: true })
try {
  console.log('Copying the sources and their dependencies.')
  for (const [name, checkout] of Object.entries(sources)) {
    // With history of one commit: an extension reads from it which backend it stands beside.
    await command('git', ['clone', '-q', '--depth', '1', 'file://' + checkout, path.join(staging, name)])
    if (existsSync(path.join(checkout, 'pnpm-lock.yaml'))) await command('pnpm', ['install', '--prod', '--frozen-lockfile', '--ignore-scripts', '--config.package-import-method=copy'], { cwd: path.join(staging, name) })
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

/** What the functions import from npm and JSR, fetched by the runtime that will run them, in the layout it reads. */
async function denoCache(target) {
  const wanted = new Set()
  for (const directory of [path.join(template, 'volumes/functions'), ...Object.values(sources).map(source => path.join(source, 'supabase/functions'))]) {
    for (const entry of readdirSync(directory, { recursive: true })) {
      if (!/\.(ts|js|mjs)$/.test(entry)) continue
      for (const [, name] of readFileSync(path.join(directory, entry), 'utf8').matchAll(/(?:from|import)\s*\(?\s*['"]((?:npm|jsr|https):[^'"]+)['"]/g)) wanted.add(name)
    }
  }
  const work = path.join(staging, 'fetch'), volume = 'gugu-package-' + process.pid, image = toolImage(composeFile)
  mkdirSync(path.join(work, 'main'), { recursive: true })
  writeFileSync(path.join(work, 'main/index.ts'), `const names = [${[...wanted].map(name => `() => import(${JSON.stringify(name)})`).join(', ')}]
    let answer = Promise.all(names.map(load => load())).then(() => 'fetched', error => String(error))
    Deno.serve(async () => new Response(await answer))`)
  try {
    await command('docker', ['run', '-d', '--name', volume, '-v', work + ':/home/deno/functions:ro', '-v', volume + ':/root/.cache/deno', image, 'start', '--main-service', '/home/deno/functions/main'])
    let said
    for (let n = 0; n < 60 && !said; n++) {
      await new Promise(resolve => setTimeout(resolve, 2000))
      // From inside: the container needs no published port.
      said = (await command('docker', ['exec', volume, 'bash', '-c', "exec 3<>/dev/tcp/127.0.0.1/9000 && printf 'GET / HTTP/1.0\\r\\nHost: x\\r\\n\\r\\n' >&3 && timeout 100 cat <&3"]).catch(() => '')).split('\r\n\r\n')[1]
    }
    if (!said?.includes('fetched')) throw Error('The functions\' packages could not be fetched: ' + (said ?? 'the runtime gave no answer'))
    console.log('  ' + [...wanted].sort().join('\n  '))
    await command('docker', ['stop', volume])
    await command('bash', ['-o', 'pipefail', '-c', 'docker run --rm --network none --entrypoint tar -v "$1":/cache:ro "$2" -C /cache -czf - . > "$3"', 'cache', volume, image, target])
  } finally {
    await command('docker', ['rm', '-f', volume]).catch(() => {})
    await command('docker', ['volume', 'rm', volume]).catch(() => {})
    rmSync(work, { recursive: true, force: true })
  }
}
