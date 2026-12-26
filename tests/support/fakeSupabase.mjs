// Stands in for the part of Supabase the installer talks to: consent, tokens and the Management API.
import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'

export async function startFakeSupabase() {
  const codes = new Map(), grants = new Map()
  const fake = {
    projects: [], calls: [], mail: {}, full: false, revokeFails: 0, readyAfter: 1, grants,
    close: () => { server.closeAllConnections(); server.close() },
  }
  const server = createServer(async (request, response) => {
    let text = ''
    for await (const chunk of request) text += chunk
    const url = new URL(request.url, fake.url), route = request.method + ' ' + url.pathname
    const json = (status, body) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    if (route === 'GET /v1/oauth/authorize') {
      const query = url.searchParams, code = randomUUID(), back = (values) => query.get('redirect_uri') + '?' + new URLSearchParams({ ...values, state: query.get('state'), iss: 'https://api.supabase.com' })
      codes.set(code, { challenge: query.get('code_challenge'), redirect: query.get('redirect_uri') })
      if (query.get('code_challenge_method') !== 'S256') return json(400, {})
      return response.writeHead(200, { 'content-type': 'text/html' }).end(`<h1>Fake Supabase</h1><p><a id="allow" href="${back({ code })}">Authorize</a></p><p><a id="deny" href="${back({ error: 'access_denied' })}">Cancel</a></p>`.replaceAll('&', '&amp;'))
    }
    if (route === 'POST /v1/oauth/token') {
      const form = new URLSearchParams(text), kept = codes.get(form.get('code'))
      codes.delete(form.get('code'))
      if (request.headers.authorization !== 'Basic ' + Buffer.from('client:client-secret').toString('base64')
        || kept?.challenge !== createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') || kept.redirect !== form.get('redirect_uri')) return json(400, { message: 'invalid grant' })
      const grant = { access_token: 'access-' + randomUUID(), refresh_token: 'refresh-' + randomUUID(), expires_in: 86400, scope: 'organizations:read projects:write' }
      grants.set(grant.refresh_token, grant.access_token)
      return json(201, grant)
    }
    if (route === 'POST /v1/oauth/revoke') {
      const body = JSON.parse(text)
      fake.calls.push('revoke')
      await fake.onRevoke?.()
      if (fake.revokeFails-- > 0) return json(500, {})
      grants.delete(body.refresh_token)
      return response.writeHead(204).end()
    }
    if (![...grants.values()].includes(request.headers.authorization?.slice(7))) return json(401, { message: 'Unauthorized' })
    const [, ref, rest] = /^\/v1\/projects\/([a-z]{20})(.*)$/.exec(url.pathname) ?? []
    const project = fake.projects.find((entry) => entry.id === ref)
    if (route === 'GET /v1/organizations') return json(200, [{ slug: 'organization', name: 'my-gugu' }])
    if (route === 'GET /v1/projects') return json(200, fake.projects)
    if (route === 'POST /v1/projects') {
      const body = JSON.parse(text)
      fake.calls.push('create')
      if (fake.full) return json(400, { message: 'The following organization members have reached their maximum limits for the number of active free projects within organizations where they are an administrator or owner: person (2 project limit).' })
      const id = Array.from({ length: 20 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join('')
      fake.projects.push({ id, name: body.name, region: body.region_selection.code, passwordLength: body.db_pass.length, asked: 0 })
      return json(201, { id })
    }
    if (!project) return json(404, { message: 'Project not found' })
    if (request.method === 'GET' && rest === '') return json(200, { id: ref, status: project.asked++ < fake.readyAfter ? 'COMING_UP' : 'ACTIVE_HEALTHY' })
    if (request.method === 'GET' && rest === '/config/auth') return json(200, { smtp_host: fake.mail.smtp_host ?? null })
    if (request.method === 'PATCH' && rest === '/config/auth') { fake.calls.push('mail'); Object.assign(fake.mail, JSON.parse(text)); return json(200, {}) }
    return json(404, { message: 'Not part of the fake' })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  fake.url = 'http://127.0.0.1:' + server.address().port
  return fake
}
