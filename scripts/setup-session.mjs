// What an installation, a backup and a restore need while a server is stopped: nobody has to keep the terminal open.
import { spawn } from 'node:child_process'

/** The SSH connection may go away. The work goes on, and what it prints afterwards is lost. */
export function outliveTerminal() {
  process.on('SIGHUP', () => {})
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {})
}

/**
 * Runs commands out of reach of the terminal's signals. The caller decides what Ctrl-C means: `onStop` is called once, and
 * check() throws from then on.
 */
export function interruptible(onStop) {
  let stopped = false
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
    if (stopped) return
    stopped = true
    console.log('Interrupted. Cleaning up, please wait.')
    onStop()
  })
  return { check() { if (stopped) throw Error('Interrupted') } }
}

export function command(program, args, { cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = ''
    child.stdout.setEncoding('utf8').on('data', text => { out += text })
    child.stderr.setEncoding('utf8').on('data', text => { err = (err + text).slice(-4000) })
    child.on('error', reject)
    child.on('close', (code, signal) => code === 0 ? resolve(out)
      : reject(Error(`${program} ${args.slice(0, 2).join(' ')} failed (${code ?? signal}).\n${err.trim()}`)))
  })
}

/** The functions' image has GNU tar, which keeps the types Storage records in a file's extended attributes. */
export const toolImage = compose => compose.match(/^\s+image: (supabase\/edge-runtime:\S+)$/m)?.[1]
export const tar = "tar --numeric-owner --xattrs --xattrs-include='user.*'"
