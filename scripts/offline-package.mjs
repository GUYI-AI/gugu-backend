import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

/**
 * @@@offline-package - scripts/package-linux.mjs puts this checkout beside the images and packages it needs. Setup takes
 * them from there, whatever is missing on the machine. In an ordinary checkout there is no such file and nothing happens.
 */
export function offlinePackage(root) {
  const at = path.join(root, '..'), manifest = path.join(at, 'gugu-package.json')
  if (!existsSync(manifest)) return null
  const { images } = JSON.parse(readFileSync(manifest, 'utf8'))
  return {
    /** The images, into the local Docker engine. */
    load(docker) {
      const here = new Set(docker('image', 'ls', '--format', '{{.Repository}}:{{.Tag}}').split('\n'))
      if (images.every(image => here.has(image))) return
      console.log('Loading the images from the package. This takes a few minutes.')
      docker('load', '-q', '-i', path.join(at, 'images.tar.gz'))
    },
    /** The functions' npm packages, into the volume their runtime reads. What is there already stays. */
    fill(docker, { name, project, image }) {
      docker('volume', 'create', '--label', 'com.docker.compose.project=' + project, '--label', 'com.docker.compose.volume=deno-cache', name)
      docker('run', '--rm', '--network', 'none', '--user', '0', '--entrypoint', 'tar', '-v', name + ':/cache',
        '-v', path.join(at, 'deno-cache.tar.gz') + ':/deno-cache.tar.gz:ro', image, '-xzf', '/deno-cache.tar.gz', '-C', '/cache')
    },
  }
}
