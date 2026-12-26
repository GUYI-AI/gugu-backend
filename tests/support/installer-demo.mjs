// The installer page with everything behind it replaced: node tests/support/installer-demo.mjs, then open http://localhost:8787
// Any mail settings work and the code is printed here. A project named "full", "break" or "stay" shows that failure, and so
// do the email key "wrong" or "down" and a sender at example.com.
import { setTimeout as sleep } from 'node:timers/promises'
import { createInstaller } from '../../services/installer/src/server.mjs'
import { StepError, createSupabase } from '../../services/installer/src/supabase.mjs'
import { startFakeSupabase } from './fakeSupabase.mjs'

const origin = 'http://localhost:8787', fake = await startFakeSupabase(), broken = new Set()
const real = createSupabase({ clientId: 'client', clientSecret: 'client-secret', redirectUri: origin + '/oauth/callback', api: fake.url })
const installer = createInstaller({
  origin, log: (event, facts) => console.log(event, facts ?? ''), pause: 1000, check: () => sleep(1000),
  supabase: { ...real, createProject(token, project) { fake.full = project.name === 'full'; fake.revokeFails = project.name === 'stay' ? 9 : 0; return real.createProject(token, project) } },
  async sendCode(mail, code) {
    const failure = { wrong: 'mail_auth', down: 'mail_connect' }[mail.pass] ?? (/example\.com$/.test(mail.from) && 'mail_domain')
    if (failure) throw new StepError(failure)
    console.log('code', code)
  },
  async install({ ref, onStep }) {
    onStep('database', 0, 1)
    await sleep(3000)
    if (fake.projects.find((project) => project.id === ref).name === 'break' && !broken.has(ref)) { broken.add(ref); throw new Error('Supabase Management API /database/query failed: HTTP 544') }
    for (let done = 0; done < 7; done++) { onStep('functions', done, 7); await sleep(700) }
    return { publicUrl: 'https://' + ref + '.supabase.co' }
  },
})
installer.server.listen(8787, '127.0.0.1', () => console.log('Open ' + origin))
