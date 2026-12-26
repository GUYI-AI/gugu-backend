// One installation, from a project that is starting to an authorization that is gone. Every step can run again.
import { setTimeout as sleep } from 'node:timers/promises'
import { StepError } from './supabase.mjs'

export const jobs = ['project', 'mail', 'database', 'functions', 'check']

export function createRunner({ supabase, install, check, limit = 10, readyWithin = 10 * 60_000, pause = 5000, log }) {
  const busy = new Set()
  const waiting = []
  let running = 0
  const enter = async (signal) => {
    if (running < limit) running++
    else await new Promise((resolve, reject) => {
      waiting.push(resolve)
      signal.addEventListener('abort', () => {
        const place = waiting.indexOf(resolve)
        if (place >= 0) { waiting.splice(place, 1); reject(signal.reason) }
      })
    })
  }
  const leave = () => { const next = waiting.shift(); if (next) next(); else running-- }

  /** Tries three times. Afterwards nobody here holds the authorization, whether Supabase ended it or not. */
  async function release(session) {
    const { refresh } = session
    session.token = session.refresh = session.mail = null
    if (!refresh) return true
    for (let attempt = 1; ; attempt++) {
      try { await supabase.revoke(refresh); return true } catch {
        log('revoke_failed', { session: session.tag, attempt })
        if (attempt === 3) return false
        await sleep(pause)
      }
    }
  }

  async function steps(session, signal) {
    const { token, ref, run } = session
    const at = (job, done = 0, total = 0) => {
      signal.throwIfAborted()
      if (job !== run.job) log('step', { session: session.tag, job })
      Object.assign(run, { job, done, total })
    }
    at('project')
    for (const until = Date.now() + readyWithin; !await supabase.projectReady(token, ref); await sleep(pause)) {
      signal.throwIfAborted()
      if (Date.now() > until) throw new StepError('project_slow')
    }
    at('mail')
    if (session.mail) {
      await supabase.setMail(token, ref, session.mail)
      session.mail = null
    }
    const { publicUrl } = await install({
      ref, token, signal, log: () => {}, warn: () => {}, onStep: at,
    })
    at('check')
    await check(publicUrl)
    return publicUrl
  }

  return {
    release,
    active: () => running,
    /** Starts in the background; the page reads session.run. After `left` ms it is over, whatever it waits for. */
    start(session, left) {
      if (busy.has(session.ref)) return false
      busy.add(session.ref)
      const began = Date.now()
      session.run = { active: true, job: session.run?.job ?? 'project', done: 0, total: 0, error: null }
      session.running = (async () => {
        const signal = AbortSignal.timeout(Math.max(left, 0))
        let entered = false
        try {
          await enter(signal)
          entered = true
          const address = await Promise.race([steps(session, signal),
            new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))])
          // Say so only once the authorization is really gone, or known to need the person's hand.
          session.revoked = await release(session)
          session.address = address
          log('installed', { session: session.tag, ms: Date.now() - began, revoked: session.revoked })
        } catch (error) {
          let detail = String(error.detail ?? error.message ?? '')
          for (const secret of [session.token, session.mail?.pass]) if (secret) detail = detail.replaceAll(secret, '[redacted]')
          detail = detail.slice(-1500)
          log('install_failed', { session: session.tag, job: session.run.job, ms: Date.now() - began, status: Number(/(?:HTTP|status) (\d{3})/.exec(detail)?.[1]) || undefined })
          // The person ended the authorization in Supabase, or it ran out.
          if (/(?:HTTP|status) 401/.test(detail)) session.token = session.refresh = null
          if (signal.aborted) await release(session)
          session.run.error = { code: error instanceof StepError ? error.code : 'install', detail }
        } finally {
          session.run.active = false
          busy.delete(session.ref)
          if (entered) leave()
        }
      })()
      return true
    },
  }
}
