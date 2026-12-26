// The web server. Sessions are in memory only: a restart forgets every authorization, and the person approves once more.
import { createServer } from 'node:http'
import { randomBytes, randomInt } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRunner, jobs } from './install.mjs'
import { mailSettings } from './mail.mjs'
import { StepError } from './supabase.mjs'

const minute = 60_000, hour = 60 * minute
const random = () => randomBytes(32).toString('base64url')
const files = Object.fromEntries([['/', 'index.html', 'text/html; charset=utf-8'], ['/app.js', 'app.js', 'text/javascript; charset=utf-8'],
  ['/style.css', 'style.css', 'text/css; charset=utf-8'], ['/archivo.woff2', 'archivo.woff2', 'font/woff2'], ['/bird.png', 'bird.png', 'image/png']]
  .map(([route, file, type]) => [route, { type, body: readFileSync(new URL('../page/' + file, import.meta.url)) }]))
const headers = {
  'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
}

/** Counts events per key inside a moving window. */
export function createLimiter(max, window, now = Date.now) {
  const events = new Map()
  return {
    take(key) {
      const recent = (events.get(key) ?? []).filter((at) => at > now() - window)
      if (recent.length >= max) return false
      events.set(key, [...recent, now()])
      return true
    },
    sweep() { for (const [key, times] of events) if (times.at(-1) <= now() - window) events.delete(key) },
  }
}

export function createInstaller({ origin, supabase, install, check, sendCode, log, pause, now = Date.now, idle = hour, longest = 2 * hour }) {
  const sessions = new Map()
  const runner = createRunner({ supabase, install, check, pause, log })
  const starts = createLimiter(10, hour, now)
  const recipients = createLimiter(5, 24 * hour, now)
  const secure = origin.startsWith('https:')
  let closing = false

  const cookies = (request) => Object.fromEntries((request.headers.cookie ?? '').split(/;\s*/).map((pair) => pair.split('=', 2)))
  const cookie = (name, value, maxAge) => `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`
  // Not a secret: it lets this browser find its half-installed project after the session is gone.
  const projectOf = (jar) => /^[a-z]{20}$/.test(jar.gugu_project ?? '') ? jar.gugu_project : null

  function view(session, ref) {
    if (!session) return ref ? 'expired' : 'start'
    if (session.address) return 'done'
    // Also while the authorization is being ended, when the token is already gone.
    if (session.run?.active) return 'run'
    if (!session.token) return session.denied ? 'denied' : session.ref ?? ref ? 'expired' : 'start'
    if (session.run) return 'run'
    if (!session.ref) return session.others && !session.accepted ? 'used' : 'project'
    return session.code ? 'code' : 'mail'
  }
  function state(session, ref) {
    const { run } = session ?? {}
    return {
      view: view(session, ref), others: session?.others ?? 0, denied: session?.denied ?? null, to: session?.mail?.to ?? null,
      run: run ? { active: run.active, job: jobs.indexOf(run.job), done: run.done, total: run.total, error: run.error } : null,
      address: session?.address ?? null, revoked: session?.revoked ?? null,
    }
  }

  async function forget(session) {
    sessions.delete(session.id)
    await runner.release(session)
  }
  /** Ends what nobody finished. A running installation ends itself at the overall limit (begin). */
  async function sweep() {
    starts.sweep(); recipients.sweep()
    await Promise.all([...sessions.values()].filter((session) => !session.run?.active
      && (session.touched <= now() - idle || session.created <= now() - longest)).map(forget))
  }

  function begin(session) {
    if (!runner.start(session, session.created + longest - now())) throw new StepError('busy')
  }
  const actions = {
    organization(session) { if (view(session) === 'used') session.accepted = true },
    async project(session, form) {
      if (view(session) !== 'project') return
      const name = typeof form.name === 'string' ? form.name.trim() : ''
      if (!name || name.length > 40 || !['apac', 'americas', 'emea'].includes(form.region)) throw new StepError('invalid')
      session.ref = await supabase.createProject(session.token, { slug: session.slug, name, region: form.region })
      log('project_created', { session: session.tag })
    },
    async mail(session, form) {
      if (!['mail', 'code'].includes(view(session))) return
      const mail = mailSettings(form)
      if (!mail) throw new StepError('invalid')
      if (session.letters >= 5 || !recipients.take(mail.to.toLowerCase())) throw new StepError('mail_limit')
      session.letters++
      const code = String(randomInt(1_000_000)).padStart(6, '0')
      await sendCode(mail, code)
      Object.assign(session, { mail, code, tries: 0 })
    },
    /** Back to the settings; the page still holds what was typed. */
    change(session) { if (view(session) === 'code') session.mail = session.code = null },
    code(session, form) {
      if (view(session) !== 'code') return
      // Six digits and five attempts, then a new email.
      if (++session.tries > 5) { session.mail = session.code = null; throw new StepError('code_spent') }
      if (form.code !== session.code) throw new StepError('code_wrong')
      session.code = null
      begin(session)
    },
    retry(session) { if (view(session) === 'run' && !session.run.active) begin(session) },
  }

  async function authorizeStart(request, response, session) {
    // Caddy, on the same machine, is the only client and appends the address it saw.
    const ip = String(request.headers['x-forwarded-for'] ?? '').split(',').at(-1).trim() || request.socket.remoteAddress
    if (closing || !starts.take(ip)) {
      response.writeHead(closing ? 503 : 429, { ...headers, 'content-type': 'text/plain; charset=utf-8' })
      return response.end('现在用的人有点多，过一会儿再试。\nBusy right now. Please try again later.\n')
    }
    if (session?.run?.active) return redirect(response, '/')
    // Before asking again, end the earlier approval: another organization may be chosen this time.
    if (session) await forget(session)
    const next = {
      id: random(), tag: randomBytes(4).toString('hex'), state: random(), verifier: random(), created: now(), touched: now(),
      token: null, refresh: null, ref: null, others: 0, accepted: false, mail: null, code: null, tries: 0, letters: session?.letters ?? 0,
    }
    sessions.set(next.id, next)
    log('authorize', { session: next.tag })
    redirect(response, supabase.authorizeUrl(next), [cookie('gugu_session', next.id, 2 * 3600)])
  }

  async function callback(url, response, session, remembered) {
    const query = url.searchParams
    if (!session?.state || query.get('state') !== session.state || (query.has('iss') && query.get('iss') !== 'https://api.supabase.com')) return redirect(response, '/')
    const { verifier } = session
    // One answer per question.
    session.state = session.verifier = null
    if (!query.get('code')) { session.denied = 'cancelled'; return redirect(response, '/') }
    try {
      Object.assign(session, await supabase.exchange(query.get('code'), verifier))
      const { slug, projects } = await supabase.organization(session.token)
      session.slug = slug
      if (remembered && projects.includes(remembered)) {
        session.ref = remembered
        // Email is written to the project first, so when it is there, everything after it can go on by itself.
        if (await supabase.hasMail(session.token, remembered)) begin(session)
      } else session.others = projects.length
      log('authorized', { session: session.tag, resumed: Boolean(session.ref), scope: session.scope })
    } catch (error) {
      log('authorize_failed', { session: session.tag, code: error.code })
      await runner.release(session)
      session.denied = 'failed'
    }
    redirect(response, '/')
  }

  function redirect(response, location, set = []) {
    response.writeHead(302, { ...headers, location, ...(set.length ? { 'set-cookie': set } : {}) }).end()
  }
  function answer(response, status, body, set = []) {
    response.writeHead(status, { ...headers, 'content-type': 'application/json', ...(set.length ? { 'set-cookie': set } : {}) }).end(JSON.stringify(body))
  }
  async function form(request) {
    let text = ''
    for await (const chunk of request) if ((text += chunk).length > 16_384) throw new StepError('invalid')
    try { return JSON.parse(text || '{}') ?? {} } catch { throw new StepError('invalid') }
  }

  async function handle(request, response) {
    const url = new URL(request.url, origin), jar = cookies(request), session = sessions.get(jar.gugu_session), remembered = projectOf(jar)
    if (session) session.touched = now()
    const file = files[url.pathname]
    if (request.method === 'GET' && file) return response.writeHead(200, { ...headers, 'content-type': file.type }).end(file.body)
    if (request.method === 'GET' && url.pathname === '/oauth/start') return authorizeStart(request, response, session)
    if (request.method === 'GET' && url.pathname === '/oauth/callback') return callback(url, response, session, remembered)
    const memory = () => !session?.ref ? [] : session.address ? [cookie('gugu_project', '', 0)] : [cookie('gugu_project', session.ref, 7 * 24 * 3600)]
    if (request.method === 'GET' && url.pathname === '/api/state') return answer(response, 200, state(session, remembered), memory())
    const action = /^\/api\/(\w+)$/.exec(url.pathname)?.[1]
    if (request.method !== 'POST' || !Object.hasOwn(actions, action ?? '')) return answer(response, 404, { error: { code: 'not_found' } })
    if (request.headers.origin !== origin || request.headers['content-type'] !== 'application/json') return answer(response, 403, { error: { code: 'origin' } })
    if (!session) return answer(response, 200, state(session, remembered))
    // One action at a time: a second click must not create a second project.
    if (session.acting) return answer(response, 409, { error: { code: 'busy' } })
    session.acting = true
    let error = null
    try { await actions[action](session, await form(request)) } catch (caught) {
      error = { code: caught instanceof StepError ? caught.code : 'other', detail: caught.detail ?? '' }
      if (error.code === 'unauthorized') session.token = session.refresh = null
      log('refused', { session: session.tag, action, code: error.code })
    } finally { session.acting = false }
    answer(response, 200, { ...state(session, remembered), error }, memory())
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error) => {
      log('request_failed', { name: error?.name })
      if (response.headersSent) response.destroy(); else answer(response, 500, { error: { code: 'other' } })
    })
  })
  const timer = setInterval(() => sweep().catch(() => log('sweep_failed')), minute)
  timer.unref()
  return {
    server, sweep, sessions,
    /** Lets installations finish, then ends every authorization still held. */
    async close() {
      closing = true
      await Promise.all([...sessions.values()].map((session) => session.running))
      clearInterval(timer)
      await Promise.all([...sessions.values()].map(forget))
      server.close(); server.closeAllConnections()
    },
  }
}
