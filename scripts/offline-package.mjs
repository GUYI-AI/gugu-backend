import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statfsSync } from 'node:fs'
import path from 'node:path'

/** GB: the images take 6.1. */
const space = 8

/** Docker 29 keeps the images of a new installation with the system's containerd, whatever Docker's own directory is. */
function containerdImages(config = '/etc/containerd/config.toml') {
  let root
  try { root = readFileSync(config, 'utf8').match(/^\s*root\s*=\s*["']([^"']+)["']/m)?.[1] } catch { /* The defaults apply. */ }
  root ??= '/var/lib/containerd'
  return existsSync(root) && root
}

/**
 * @@@offline-package - scripts/package-linux.mjs puts this checkout beside the images and packages it needs. Setup, backup and
 * restore take them from there, whatever is missing on the machine. In an ordinary checkout there is no such file and nothing happens.
 */
export function offlinePackage(root) {
  const at = path.join(root, '..'), manifest = path.join(at, 'gugu-package.json')
  if (!existsSync(manifest)) return null
  const { images, commits, clientVersion } = JSON.parse(readFileSync(manifest, 'utf8'))
  return {
    commit: commits.backend,
    clientVersion,
    /** The images, into the local Docker engine, if one of those needed is missing. */
    async load(docker, needed = images) {
      const here = new Set((await docker('image', 'ls', '--format', '{{.Repository}}:{{.Tag}}')).split('\n'))
      if (needed.every(image => here.has(image))) return
      const [directory, driver] = (await docker('info', '--format', '{{.DockerRootDir}}\n{{.DriverStatus}}')).split('\n')
      for (const engine of [directory, driver.includes('io.containerd.snapshotter') && containerdImages()]) {
        // An engine in a virtual machine keeps them where this one cannot look.
        if (!engine || !existsSync(engine)) continue
        const { bavail, bsize } = statfsSync(engine), free = bavail * bsize / 1e9
        if (free < space) throw Error(`The images and a new server need ${space} GB, and ${engine} has ${free.toFixed(1)} GB free. Nothing was changed. Free some space, then run the same command again.`)
      }
      console.log('Loading the images from the package. This takes a few minutes.')
      await docker('load', '-q', '-i', path.join(at, 'images.tar'))
    },
    /** The functions' npm packages, into the volume their runtime reads. What is there already stays. */
    fill(docker, { name, project, image }) {
      docker('volume', 'create', '--label', 'com.docker.compose.project=' + project, '--label', 'com.docker.compose.volume=deno-cache', name)
      docker('run', '--rm', '--network', 'none', '--user', '0', '--entrypoint', 'tar', '-v', name + ':/cache',
        '-v', path.join(at, 'deno-cache.tar.gz') + ':/deno-cache.tar.gz:ro', image, '-xzf', '/deno-cache.tar.gz', '-C', '/cache')
    },
  }
}

/** The commit of a backend source, for an extension that belongs to one. A package has it on record and holds no Git history. */
export function sourceCommit(source) {
  const packaged = offlinePackage(source)
  if (packaged) return packaged.commit
  const git = (...args) => execFileSync('git', args, { cwd: source, encoding: 'utf8' }).trim()
  // Inside another repository Git would answer for that one.
  if (git('rev-parse', '--show-cdup')) throw Error(source + ' is neither an unpacked package nor a Git checkout')
  return git('rev-parse', 'HEAD')
}
