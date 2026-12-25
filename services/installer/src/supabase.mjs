// The parts of the Supabase Management API used before and after scripts/setup-cloud.mjs, which does the installation.
import { createHash, randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

/** A failure the page explains by its code. detail is shown as technical information: never put a credential in it. */
export class StepError extends Error {
  constructor(code, detail = '') {
    super(detail || code)
    this.code = code
    this.detail = detail
  }
}

const seconds = (n) => AbortSignal.timeout(n * 1000)

export function createSupabase({ clientId, clientSecret, redirectUri, api = 'https://api.supabase.com', fetch = globalThis.fetch }) {
  async function call(token, path, method = 'GET', body) {
    const response = await fetch(api + path, {
      method, signal: seconds(60), headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    const text = await response.text()
    let answer = null
    try { answer = text ? JSON.parse(text) : null } catch { /* Not JSON: the status says enough. */ }
    if (!response.ok) {
      const message = typeof answer?.message === 'string' ? answer.message.slice(0, 500) : ''
      throw new StepError(response.status === 401 ? 'unauthorized' : 'supabase', method + ' ' + path + ' failed: HTTP ' + response.status + (message && ': ' + message))
    }
    return answer
  }

  return {
    /** The address of Supabase's consent page. The verifier stays here; only its hash travels. */
    authorizeUrl: ({ state, verifier }) => api + '/v1/oauth/authorize?' + new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: 'code', state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    }),
    /** An authorization lasts 24 hours and an installation at most two, so it is never refreshed. */
    async exchange(code, verifier) {
      const response = await fetch(api + '/v1/oauth/token', {
        method: 'POST', signal: seconds(20),
        headers: { authorization: 'Basic ' + Buffer.from(clientId + ':' + clientSecret).toString('base64'), 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier }),
      })
      const body = await response.json().catch(() => ({}))
      if (!response.ok || !body.access_token || !body.refresh_token) throw new StepError('exchange', 'token exchange failed: HTTP ' + response.status)
      return { token: body.access_token, refresh: body.refresh_token, scope: body.scope }
    },
    /** Ends the whole authorization, the access token included. */
    async revoke(refresh) {
      const response = await fetch(api + '/v1/oauth/revoke', {
        method: 'POST', signal: seconds(20), headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, refresh_token: refresh }),
      })
      await response.body?.cancel()
      if (!response.ok) throw new StepError('supabase', 'revoke failed: HTTP ' + response.status)
    },
    /** The approved organization and the numbers of the projects already in it. */
    async organization(token) {
      const [organizations, projects] = await Promise.all([call(token, '/v1/organizations'), call(token, '/v1/projects')])
      if (organizations?.length !== 1) throw new StepError('supabase', 'expected one approved organization, got ' + organizations?.length)
      return { slug: organizations[0].slug, projects: projects.map((project) => project.id) }
    },
    async createProject(token, { slug, name, region }) {
      try {
        // The password is needed once, here. Its owner can set a new one in the dashboard.
        const project = await call(token, '/v1/projects', 'POST', {
          name, organization_slug: slug, db_pass: randomBytes(24).toString('base64url'), region_selection: { type: 'smartGroup', code: region },
        })
        return project.id
      } catch (error) {
        if (/maximum limits? for the number of active free projects/i.test(error.detail ?? '')) throw new StepError('full')
        throw error
      }
    },
    projectReady: async (token, ref) => (await call(token, '/v1/projects/' + ref)).status === 'ACTIVE_HEALTHY',
    hasMail: async (token, ref) => Boolean((await call(token, '/v1/projects/' + ref + '/config/auth')).smtp_host),
    setMail: (token, ref, mail) => call(token, '/v1/projects/' + ref + '/config/auth', 'PATCH', {
      smtp_host: mail.host, smtp_port: String(mail.port), smtp_user: mail.user, smtp_pass: mail.pass,
      smtp_admin_email: mail.from, smtp_sender_name: 'Gugu',
      // Set through this API, custom SMTP keeps the built-in sender's 2 emails an hour; the dashboard sets 30.
      rate_limit_email_sent: 30,
    }),
  }
}

/** Asks to join a private channel with the public key alone. Returns the reason it was refused, or what happened instead. */
function joinPrivately(address, key) {
  return new Promise((resolve) => {
    const socket = new WebSocket(address.replace(/^http/, 'ws') + '/realtime/v1/websocket?' + new URLSearchParams({ vsn: '1.0.0', apikey: key }))
    const end = (answer) => { clearTimeout(timer); resolve(answer); socket.close() }
    const timer = setTimeout(end, 15_000, 'no answer')
    socket.onerror = () => end('no connection')
    socket.onclose = () => end('connection closed')
    socket.onopen = () => socket.send(JSON.stringify({ topic: 'realtime:installer-check', event: 'phx_join', ref: '1', join_ref: '1', payload: { config: { private: true } } }))
    socket.onmessage = ({ data }) => {
      const { event, payload } = JSON.parse(data)
      if (event === 'phx_reply') end(String(payload.response?.reason ?? payload.status))
    }
  })
}

/**
 * What a client does first with the address: ask the installation who it is, then listen for live updates. These can start
 * later than the rest of a new project. Refusing a stranger takes the project's own rules, so that answer means they run.
 */
export async function checkServer(address, { within = 3 * 60_000, pause = 2000, join = joinPrivately } = {}) {
  const response = await fetch(address + '/functions/v1/server-info', { signal: seconds(20) })
  const body = await response.json().catch(() => null)
  if (!response.ok || body?.service !== 'gugu' || !body.anonKey) throw new StepError('check', 'server-info answered HTTP ' + response.status)
  for (const until = Date.now() + within; ; await sleep(pause)) {
    const answer = await join(address, body.anonKey)
    if (answer.startsWith('Unauthorized')) return
    if (Date.now() > until) throw new StepError('realtime', 'Realtime is not ready: ' + answer)
  }
}
