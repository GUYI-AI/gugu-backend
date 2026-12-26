import { createServer } from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mailSettings, isPublic, sendCode } from '../../../services/installer/src/mail.mjs'
import { createInstaller } from '../../../services/installer/src/server.mjs'
import { StepError, checkServer, createSupabase } from '../../../services/installer/src/supabase.mjs'
import { startFakeSupabase } from '../../support/fakeSupabase.mjs'

const mailForm = { provider: 'Resend', pass: 'mail-key-secret', from: 'no-reply@team.test', to: 'person@team.test' }
let fake: any, app: any, base: string, clock: number, codes: string[], logs: string[], installs: any[]
let installStep: (input: any) => Promise<void>, sendResult: () => void

/** Restarting is what a new process is: nothing but the browser's cookies survives. */
async function start(options = {}) {
  const supabase = createSupabase({ clientId: 'client', clientSecret: 'client-secret', redirectUri: 'http://localhost:1/oauth/callback', api: fake.url })
  app = createInstaller({
    origin: 'http://localhost:1', supabase, pause: 1, now: () => clock, log: (event: string, facts = {}) => logs.push(JSON.stringify({ event, ...facts })),
    check: async () => {}, sendCode: async (_mail: any, code: string) => { sendResult(); codes.push(code) },
    install: async (input: any) => { installs.push(input); input.onStep('database', 0, 1); await installStep(input); input.onStep('functions', 6, 7); return { publicUrl: `https://${input.ref}.supabase.co` } }, ...options,
  })
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve))
  base = 'http://127.0.0.1:' + app.server.address().port
}
beforeEach(async () => {
  clock = 1_000_000_000; codes = []; logs = []; installs = []; installStep = async () => {}; sendResult = () => {}
  fake = await startFakeSupabase()
  await start()
})
afterEach(async () => { await app.close(); fake.close() })

function browser() {
  const jar = new Map<string, string>()
  async function get(path: string, init: any = {}) {
    const response = await fetch(base + path, { redirect: 'manual', ...init, headers: { cookie: [...jar].map((pair) => pair.join('=')).join('; '), ...init.headers } })
    for (const line of response.headers.getSetCookie()) {
      const [pair, ...attributes] = line.split('; '), [name, value] = pair.split('=')
      expect(attributes).toEqual(expect.arrayContaining(['HttpOnly', 'SameSite=Lax']))
      if (value) jar.set(name, value); else jar.delete(name)
    }
    return response
  }
  const me = {
    jar, get,
    state: async () => (await get('/api/state')).json(),
    act: async (name: string, body = {}, headers = {}) => (await get('/api/' + name, { method: 'POST', body: JSON.stringify(body), headers: { origin: 'http://localhost:1', 'content-type': 'application/json', ...headers } })).json(),
    /** The consent page's answer, as an address on our side. */
    async consent(button = 'allow') {
      const page = await (await fetch((await get('/oauth/start')).headers.get('location')!)).text()
      const url = new URL(new RegExp(`id="${button}" href="([^"]+)"`).exec(page)![1].replaceAll('&amp;', '&'))
      return url.pathname + url.search
    },
    async authorize() { await get(await me.consent()); return me.state() },
    async toCode() {
      await me.authorize(); await me.act('project', { name: 'gugu', region: 'apac' })
      return me.act('mail', mailForm)
    },
    async settled() {
      await expect.poll(async () => { const s = await me.state(); return s.view !== 'run' || !s.run.active }).toBe(true)
      return me.state()
    },
  }
  return me
}

describe('the installer page\'s server', () => {
  it('goes from consent to an address, and ends the authorization before saying so', async () => {
    const me = browser()
    expect((await me.state()).view).toBe('start')
    expect((await me.authorize()).view).toBe('project')
    expect((await me.act('project', { name: 'gugu', region: 'emea' })).view).toBe('mail')
    expect(fake.projects[0]).toMatchObject({ name: 'gugu', region: 'emea', passwordLength: 32 })
    expect(await me.act('mail', mailForm)).toMatchObject({ view: 'code', to: 'person@team.test', error: null })
    expect((await me.act('code', { code: codes[0] })).view).toBe('run')
    expect(await me.settled()).toMatchObject({ view: 'done', address: `https://${fake.projects[0].id}.supabase.co`, revoked: true })
    expect(fake.mail).toEqual({ smtp_host: 'smtp.resend.com', smtp_port: '465', smtp_user: 'resend', smtp_pass: 'mail-key-secret', smtp_admin_email: 'no-reply@team.test', smtp_sender_name: 'Gugu', rate_limit_email_sent: 30 })
    expect(fake.grants.size).toBe(0)
    expect(me.jar.has('gugu_project')).toBe(false)
  })

  it('never sends the browser or the log a credential, and logs no address, project or email', async () => {
    const me = browser(), seen: string[] = []
    installStep = async ({ token }) => { throw new Error('failed with ' + token) }
    await me.toCode()
    const [session] = app.sessions.values(), secrets = [session.token, session.refresh, 'mail-key-secret', 'client-secret']
    await me.act('code', { code: codes[0] })
    seen.push(JSON.stringify(await me.settled()))
    expect(seen[0]).toContain('failed with [redacted]')
    for (const secret of secrets) expect(seen.join() + logs.join()).not.toContain(secret)
    for (const personal of ['team.test', fake.projects[0].id, codes[0], 'failed with']) expect(logs.join()).not.toContain(personal)
  })

  it('continues from the step that failed', async () => {
    const me = browser()
    let broken = true
    installStep = async () => { if (broken) throw new Error('Supabase Management API /database/query failed: HTTP 544') }
    await me.toCode(); await me.act('code', { code: codes[0] })
    expect(await me.settled()).toMatchObject({ view: 'run', run: { active: false, job: 2, error: { code: 'install', detail: expect.stringContaining('HTTP 544') } } })
    broken = false
    await me.act('retry')
    expect((await me.settled()).view).toBe('done')
    expect(fake.calls).toEqual(['create', 'mail', 'revoke'])
  })

  it('after a restart asks for consent once more and goes on in the same project', async () => {
    const me = browser()
    installStep = async () => { throw new Error('interrupted') }
    await me.toCode(); await me.act('code', { code: codes[0] }); await me.settled()
    await app.close()
    expect(fake.grants.size).toBe(0)
    installStep = async () => {}
    await start()
    expect((await me.state()).view).toBe('expired')
    await me.authorize()
    expect(await me.settled()).toMatchObject({ view: 'done', address: `https://${fake.projects[0].id}.supabase.co` })
    expect(fake.projects).toHaveLength(1)
  })

  it('asks for the email settings again when the restart came before they were saved', async () => {
    const me = browser()
    await me.toCode(); await app.close(); await start()
    expect((await me.authorize()).view).toBe('mail')
    expect(fake.projects).toHaveLength(1)
  })

  it('asks for consent again when the authorization was ended during the installation', async () => {
    const me = browser()
    installStep = async () => { throw new Error('Supabase Management API /database/query failed: HTTP 401: Unauthorized') }
    await me.toCode(); await me.act('code', { code: codes[0] })
    expect((await me.settled()).view).toBe('expired')
  })

  it('says when access could not be removed, and keeps nothing that could use it', async () => {
    const me = browser()
    fake.revokeFails = 3
    await me.toCode(); await me.act('code', { code: codes[0] })
    expect(await me.settled()).toMatchObject({ view: 'done', revoked: false })
    const [session] = app.sessions.values()
    expect([session.token, session.refresh, session.mail]).toEqual([null, null, null])
  })

  it('is still installing while the authorization is being ended, and then says how that went', async () => {
    const me = browser(), seen: any[] = []
    // Two refusals, so the authorization takes a while to end.
    fake.revokeFails = 2
    fake.onRevoke = async () => { seen.push(await me.state()) }
    await me.toCode(); await me.act('code', { code: codes[0] })
    expect(await me.settled()).toMatchObject({ view: 'done', revoked: true })
    expect(seen).toHaveLength(3)
    for (const state of seen) expect(state).toMatchObject({ view: 'run', run: { active: true, error: null }, address: null })
  })

  it('ends an installation that hangs, and its authorization, at the overall limit', async () => {
    await app.close(); await start({ longest: 1000 })
    const me = browser()
    let ended: AbortSignal | undefined
    installStep = ({ signal }) => { ended = signal; return new Promise(() => {}) }
    await me.toCode(); await me.act('code', { code: codes[0] })
    await expect.poll(async () => (await me.state()).view, { timeout: 5000 }).toBe('expired')
    expect(ended!.aborted).toBe(true)
    expect(fake.grants.size).toBe(0)
    // One more approval goes on in the same project, and the slot is free again.
    installStep = async () => {}
    await me.authorize()
    expect((await me.settled()).view).toBe('done')
    expect(fake.projects).toHaveLength(1)
  })

  it('warns about an organization in use, and explains a full free plan', async () => {
    const me = browser()
    fake.projects.push({ id: 'a'.repeat(20) })
    expect(await me.authorize()).toMatchObject({ view: 'used', others: 1 })
    expect((await me.act('project', { name: 'gugu', region: 'apac' })).view).toBe('used')
    expect((await me.act('organization')).view).toBe('project')
    fake.full = true
    expect(await me.act('project', { name: 'gugu', region: 'apac' })).toMatchObject({ view: 'project', error: { code: 'full' } })
    // Choosing another organization ends the first approval.
    await me.get('/oauth/start')
    expect(fake.grants.size).toBe(0)
  })

  it('creates one project for two clicks', async () => {
    const me = browser(), project = { name: 'gugu', region: 'apac' }
    await me.authorize()
    await Promise.all([me.act('project', project), me.act('project', project)])
    expect(fake.projects).toHaveLength(1)
  })

  it('accepts an answer from Supabase only once, in the browser that asked', async () => {
    const me = browser(), other = browser(), path = await me.consent()
    await other.get(path)
    expect((await other.state()).view).toBe('start')
    expect((await me.get(path)).headers.get('location')).toBe('/')
    expect((await me.state()).view).toBe('project')
    await me.get(path)
    expect((await me.state()).view).toBe('project')
    const denied = browser()
    await denied.get(await denied.consent('deny'))
    expect(await denied.state()).toMatchObject({ view: 'denied', denied: 'cancelled' })
  })

  it('refuses a change sent from another site', async () => {
    const me = browser()
    await me.authorize()
    expect(await me.act('project', { name: 'gugu', region: 'apac' }, { origin: 'https://elsewhere.test' })).toEqual({ error: { code: 'origin' } })
    expect(fake.projects).toHaveLength(0)
  })

  it('limits codes, test emails and starts', async () => {
    const me = browser()
    await me.toCode()
    const wrong = codes[0] === '000000' ? '000001' : '000000'
    for (let i = 0; i < 5; i++) expect(await me.act('code', { code: wrong })).toMatchObject({ view: 'code', error: { code: 'code_wrong' } })
    expect(await me.act('code', { code: codes[0] })).toMatchObject({ view: 'mail', error: { code: 'code_spent' } })
    for (let i = 0; i < 4; i++) expect((await me.act('mail', { ...mailForm, to: i + '@team.test' })).view).toBe('code')
    expect((await me.act('mail', mailForm)).error.code).toBe('mail_limit')
    expect(codes).toHaveLength(5)
    // A new approval in the same browser does not reset the count of emails.
    await me.authorize()
    expect((await me.act('mail', { ...mailForm, to: 'new@team.test' })).error.code).toBe('mail_limit')
    const from = { headers: { 'x-forwarded-for': '1.1.1.1, 9.9.9.9' } }
    for (let i = 0; i < 10; i++) expect((await browser().get('/oauth/start', from)).status).toBe(302)
    expect((await browser().get('/oauth/start', from)).status).toBe(429)
  })

  it('ends an authorization nobody used for an hour', async () => {
    const me = browser()
    await me.toCode()
    clock += 59 * 60_000; await app.sweep()
    expect(fake.grants.size).toBe(1)
    clock += 2 * 60_000; await app.sweep()
    expect(fake.grants.size).toBe(0)
    expect(app.sessions.size).toBe(0)
  })

  it('shows why a test email failed and keeps waiting for settings', async () => {
    const me = browser()
    sendResult = () => { throw new StepError('mail_domain') }
    expect(await me.toCode()).toMatchObject({ view: 'mail', error: { code: 'mail_domain' } })
  })
})

describe('the check before the address is shown', () => {
  let server: any, address: string
  beforeEach(async () => {
    server = createServer((_request, response) => response.end(JSON.stringify({ service: 'gugu', anonKey: 'public-key' })))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    address = 'http://127.0.0.1:' + server.address().port
  })
  afterEach(() => server.close())
  const refused = 'Unauthorized: You do not have permissions to read from this Channel topic: installer-check'

  it('waits until live updates judge who may join a private channel', async () => {
    const answers = ['no answer', 'the database is starting', refused], asked: string[][] = []
    await checkServer(address, { pause: 1, join: async (...args: string[]) => { asked.push(args); return answers[asked.length - 1] } })
    expect(asked).toEqual(Array(3).fill([address, 'public-key']))
  })
  it('stops with the last answer when they never do', async () => {
    await expect(checkServer(address, { pause: 1, within: 20, join: async () => 'the database is starting' }))
      .rejects.toMatchObject({ code: 'realtime', detail: expect.stringContaining('the database is starting') })
  })
})

describe('the mail server a person names', () => {
  it('accepts known services and complete custom settings only', () => {
    expect(mailSettings(mailForm)).toMatchObject({ host: 'smtp.resend.com', port: 465, user: 'resend' })
    expect(mailSettings({ ...mailForm, provider: 'Brevo', user: 'me' })).toMatchObject({ host: 'smtp-relay.brevo.com', port: 587, user: 'me' })
    const own = { ...mailForm, provider: 'Other', host: 'smtp.team.test', port: '587', user: 'me' }
    expect(mailSettings(own)).toMatchObject({ host: 'smtp.team.test', port: 587 })
    for (const bad of [{ port: '25' }, { host: '127.0.0.1' }, { host: 'localhost' }, { user: '' }, { from: 'a@b.test\r\nBcc: x@y.test' }, { to: 'a@b.test,c@d.test' }, { provider: 'constructor' }]) {
      expect(mailSettings({ ...own, ...bad })).toBeNull()
    }
  })
  it('is never inside a private network', async () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '100.64.0.1', '169.254.169.254', '172.31.0.1', '192.168.1.1', '0.0.0.0', '224.0.0.1', '255.255.255.255']) expect(isPublic(ip)).toBe(false)
    for (const ip of ['1.1.1.1', '8.8.8.8', '172.32.0.1']) expect(isPublic(ip)).toBe(true)
    await expect(sendCode({ ...mailForm, host: 'localhost', port: 465, user: 'u' }, '123456')).rejects.toMatchObject({ code: 'mail_connect' })
  })
})
