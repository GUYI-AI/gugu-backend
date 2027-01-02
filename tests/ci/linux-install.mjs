// A disposable copy of the upstream Docker directory and a separate checkout of the release to upgrade from.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { createClient } from '@supabase/supabase-js'
import { releases } from '../../scripts/foundation.mjs'
import { schemaPlaceholder } from '../../scripts/setup-common.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const first = path.resolve(process.argv[2])
let stack = path.resolve(process.argv[3])
const port = Number(process.env.GUGU_TEST_API_PORT || 54551)
const origin = 'http://127.0.0.1:' + port
const inbox = 'http://127.0.0.1:' + (port + 1)
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trim()
assert.equal(run('git', ['rev-parse','HEAD'], first), '6ac6d2ab9f2a3703c2991a4cd734d87075e49a07')
assert.ok(!existsSync(path.join(stack, '.env')), 'Use a new, empty stack')
let client = mkdtempSync(path.join(stack, 'test-client-'))
writeFileSync(path.join(client, 'package.json'), '{"name":"gugu"}')
const sql = query => run('docker', ['compose','exec','-T','db','psql','-X','-v','ON_ERROR_STOP=1','-U','postgres','-d','postgres','-Atq','-c',query], stack)
const setting = name => sql(`SELECT substr(c, length('${name}=') + 1) FROM pg_db_role_setting s, unnest(s.setconfig) c WHERE s.setrole='authenticator'::regrole AND s.setdatabase=0 AND starts_with(c, '${name}=')`)
const recreateRest = () => run('docker', ['compose', 'up', '-d', '--wait', '--no-deps', '--force-recreate', 'rest'], stack)
const ledger = () => sql("SELECT count(*) FROM gugu_install.releases WHERE version<>'foundation-v1'")
function install(source) {
  try {
    execFileSync(process.execPath, ['scripts/setup-linux.mjs', '--stack-dir', stack,
      '--client-dir', client, '--source-dir', source, '--api-port', String(port), '--inbox-port', String(port + 1)],
      { cwd: root, stdio: 'inherit' })
  } catch (error) {
    reportPulls()
    throw error
  }
}
// Setup withholds Docker's output, which can quote the stack's settings. After a failure, pull each image the host
// still lacks by name: `docker pull` reads no .env, so its message is safe in a public log.
function reportPulls() {
  let images
  try {
    const { services } = JSON.parse(run('docker', ['compose','config','--format','json'], stack))
    images = [...new Set(Object.values(services).filter(service => service.image && !service.build).map(service => service.image))]
  } catch {
    // Compose's own error can quote settings too.
    return console.log('Image check: could not read the Compose configuration.')
  }
  const missing = images.filter(image => spawnSync('docker', ['image','inspect',image], {stdio:'ignore'}).status !== 0)
  console.log(`Image check: ${missing.length} of ${images.length} images are not on this host.`)
  for (const image of missing) {
    const pull = spawnSync('docker', ['pull','--quiet',image], {encoding:'utf8', timeout:120000})
    console.log(`Image check: ${image}: ` + (pull.status === 0 ? 'pulled on this attempt' : pull.stderr?.trim() || String(pull.error?.code ?? pull.signal)))
  }
}
const config = () => parseEnv(readFileSync(path.join(client,'.envs/local.env'),'utf8'))
function check(ok, what) { if (!ok) throw Error(what) }
async function ready(url) {
  for (let n = 0; n < 60; n++) {
    const response = await fetch(url, {headers:{apikey:config().VITE_SUPABASE_ANON_KEY}, signal:AbortSignal.timeout(2000)}).catch(() => null)
    if (response) await response.body?.cancel()
    if (response?.ok) return
    await delay(1000)
  }
  throw Error('Loopback service did not become ready')
}
async function login() {
  const client = createClient(origin, config().VITE_SUPABASE_ANON_KEY, {auth:{autoRefreshToken:false,persistSession:false}})
  const email = 'linux-' + randomUUID() + '@gugu.test'
  const issued = await client.auth.signInWithOtp({email})
  check(!issued.error, 'Email sign-up failed: ' + issued.error?.code)
  for (let n = 0; n < 60; n++) {
    const {messages} = await (await fetch(inbox + '/api/v1/messages')).json()
    const letter = messages.find(m => m.To.some(to => to.Address === email))
    if (!letter) { await delay(500); continue }
    const mail = await (await fetch(inbox + '/api/v1/message/' + letter.ID)).json()
    const token = mail.HTML.match(/<strong>(\d{6})<\/strong>/)?.[1]
    check(token, 'Missing six-digit confirmation code')
    const {data, error} = await client.auth.verifyOtp({email, token, type:'email'})
    check(!error && data.user, 'Code verification failed')
    return {client, id:data.user.id, email}
  }
  throw Error('No confirmation email')
}
async function phoneSignUp(refusal) {
  const client = createClient(origin, config().VITE_SUPABASE_ANON_KEY, {auth:{autoRefreshToken:false,persistSession:false}})
  const digits = '1555' + String(Date.now()).slice(-7)
  const { data, error } = await client.auth.signUp({phone:'+' + digits, password:randomUUID()})
  assert.equal(data.session, null, 'A phone number must not sign in before its code is checked')
  assert.match(String(error?.message), refusal)
  assert.equal(sql(`SELECT count(*) FROM auth.users WHERE phone='${digits}'`), '0')
}
// Where the extension closed sign-up, an unknown address gets no account and a known one still signs in.
async function signUpClosed(known) {
  assert.equal(parseEnv(readFileSync(path.join(stack, '.env'), 'utf8')).DISABLE_SIGNUP, 'true', 'The stack .env says what the server does')
  const client = createClient(origin, config().VITE_SUPABASE_ANON_KEY, {auth:{autoRefreshToken:false,persistSession:false}})
  const email = 'stranger-' + randomUUID() + '@gugu.test'
  assert.equal((await client.auth.signInWithOtp({email})).error?.code, 'signup_disabled')
  assert.equal((await client.auth.signUp({email, password:randomUUID()})).error?.code, 'signup_disabled')
  assert.equal(sql(`SELECT count(*) FROM auth.users WHERE email='${email}'`), '0')
  // Auth mails one address once a minute, and this runs more often than that.
  const again = (await client.auth.signInWithOtp({email:known})).error?.code
  assert.ok(again === undefined || again === 'over_email_send_rate_limit', 'An existing account was refused: ' + again)
}
async function result(p, stage) {
  const {data,error}=await p
  check(!error, stage + ' failed: ' + error?.code)
  return data
}
async function file(user, route, body) {
  const session = (await user.client.auth.getSession()).data.session
  const answer = await fetch(origin + '/functions/v1/attachments/' + route, {method:'POST',
    headers:{apikey:config().VITE_SUPABASE_ANON_KEY,Authorization:'Bearer '+session.access_token,'Content-Type':'application/json'},
    body:JSON.stringify(body)})
  check(answer.ok, route + ' refused: HTTP ' + answer.status)
  return answer.json()
}
function local(url) {
  check(new URL(url).origin===origin,'Signed storage URL must use the public project origin')
  return url
}
const group = randomUUID(), message = randomUUID(), attachment = randomUUID()
const text = 'Upgrade proof ' + randomUUID()
const bytes = Buffer.from(text + '\n')
async function communicate(sender,reader) {
  const a=sender.client, b=reader.client
  const request = randomUUID()
  await result(a.schema('identity').from('friend_requests').insert({id:request,sender_id:sender.id,receiver_id:reader.id}), 'friend request')
  await result(b.schema('identity').rpc('accept_friend_request_by_id',{p_request_id:request,p_locale:'en'}), 'accept friendship')
  await result(a.schema('chat').rpc('create_gugu_group',{p_chat_id:group,p_name:'Upgrade proof',p_owner_user_id:sender.id,p_initial_members:[]}), 'create group')
  const invite = await result(a.schema('chat').rpc('request_group_invitation_as', {
    p_chat_id: group, p_invitee_user_id: reader.id, p_message: 'Join the upgrade test', p_as_user_id: sender.id,
  }), 'invite reader')
  await result(b.schema('chat').rpc('decide_group_invitation_as', {
    p_invitation_id: invite.invitation_id, p_accept: true, p_as_user_id: reader.id,
  }), 'join group')
  await result(a.schema('chat').rpc('send_message_idempotent',{p_message_id:message,p_chat_id:group,p_sender_user_id:sender.id,p_to_user_ids:[],p_content:text,p_content_type:'text',p_reply_to_message_id:null,p_thread_root_id:null,p_is_thread_root:false,p_is_whisper:false}),'send message')
  const plan = await file(sender,'upload',{size_bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),
    content_type:'text/plain',as:sender.id,chat_id:group,request_id:randomUUID()})
  check(plan.method==='PUT','Expected signed native Storage upload')
  const put = await fetch(local(plan.url),{method:plan.method,body:bytes,headers:plan.headers,redirect:'error'})
  check(put.ok,'Storage upload failed: HTTP '+put.status)
  await file(sender,'commit',{files:[{staging_key:plan.staging_key,message_id:attachment,chat_id:group,sender_user_id:sender.id,file_name:'proof.txt',content_type:'text/plain',to_user_ids:[]}]})
}
async function verify(reader) {
  const messages = await result(reader.client.schema('chat').from('messages_view').select('id,content').eq('chat_id',group).in('id',[message,attachment]),'read messages')
  check(messages.length===2 && messages.some(row=>row.id===message && row.content===text),'Missing original messages')
  const {urls}=await file(reader,'urls',{refs:[{message_id:attachment}]})
  const got=await fetch(local(urls[0].url),{redirect:'error'})
  check(got.ok && Buffer.from(await got.arrayBuffer()).equals(bytes),'File changed')
  console.log('Recipient verified original session, text and file bytes.')
}

async function verifyDocuments(user) {
  const { data: { session } } = await user.client.auth.getSession()
  const advertised = (await result(user.client.rpc('capabilities'), 'capabilities')).capabilities
  assert.equal(advertised.filter(value => value === 'collab_files').length, 1)
  assert.equal(sql("SELECT pg_has_role('gugu_files_app','gugu_files','USAGE')"), 't')
  assert.equal(sql("SELECT rolcanlogin FROM pg_roles WHERE rolname='gugu_files'"), 'f')
  for (const name of ['jwks', 'db-url']) {
    const file = path.join(stack, 'volumes/gugu-files/private', name)
    assert.equal(statSync(file).mode & 0o777, name === 'jwks' ? 0o400 : 0o600)
  }
  // An anonymous HTTP document read must reach the service and be refused there. A signed-in
  // socket goes through the *exact* path the desktop uses, including its missing trailing slash.
  const denied = await fetch(origin + '/files/' + randomUUID(), { redirect: 'manual', signal: AbortSignal.timeout(5000) })
  await denied.body?.cancel()
  assert.equal(denied.status, 401)
  const socket = new WebSocket(origin.replace('http:', 'ws:') + '/files', ['gugu-files.v1', 'bearer.' + session.access_token])
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Document WebSocket timed out')), 10000)
      socket.onopen = () => { clearTimeout(timer); resolve() }
      socket.onerror = () => { clearTimeout(timer); reject(Error('Document WebSocket failed to open')) }
    })
    assert.equal(socket.protocol, 'gugu-files.v1')
  } finally { socket.close() }
}

// The Data API keeps its complete settings through a reconnect: while it cannot read them it answers 503, and once it can
// it serves the same as before with nobody's help.
async function reconnects() {
  const { rest } = JSON.parse(run('docker', ['compose', 'config', '--format', 'json'], stack)).services
  assert.equal(rest.environment.PGRST_DB_SCHEMAS, schemaPlaceholder)
  assert.equal(sql(`SELECT to_regnamespace('${schemaPlaceholder}') IS NULL`), 't')
  assert.ok(setting('pgrst.db_pre_request'))
  const schemas = setting('pgrst.db_schemas').split(',')
  for (const schema of ['public', 'identity', 'chat', 'moments']) assert.ok(schemas.includes(schema), 'The role should expose ' + schema)
  const owner = query => run('docker', ['compose','exec','-T','db','psql','-X','-v','ON_ERROR_STOP=1','-U','supabase_admin','-d','postgres','-Atq','-c',query], stack)
  // PGRST202: the schema is served and has no such function. PGRST106: the schema is not served.
  const ask = async schema => {
    const answer = await fetch(origin + '/rest/v1/rpc/no_such_function', { method: 'POST', body: '{}', signal: AbortSignal.timeout(10000),
      headers: { apikey: config().VITE_SUPABASE_ANON_KEY, 'Content-Type': 'application/json', 'Content-Profile': schema } })
    return answer.status + ' ' + (await answer.json().catch(() => ({}))).code
  }
  const all = () => Promise.all(schemas.map(ask))
  const until = async (expected, seconds) => {
    for (let n = 0; ; n++) {
      const answers = await all()
      if (answers.every(answer => answer === expected)) return
      assert.ok(n < seconds, `Expected ${expected} from every schema: ${answers}`)
      await delay(1000)
    }
  }
  await until('404 PGRST202', 1)
  owner('REVOKE SELECT ON pg_catalog.pg_db_role_setting FROM PUBLIC')
  try {
    owner("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename='authenticator'")
    await until('503 PGRST002', 10)
    // Longer than its first retries: a retry must not bring back an incomplete service.
    for (let n = 0; n < 8; n++) { await delay(1000); assert.deepEqual(new Set(await all()), new Set(['503 PGRST002'])) }
  } finally { owner('GRANT SELECT ON pg_catalog.pg_db_role_setting TO PUBLIC') }
  await until('404 PGRST202', 60)
  await verify(accounts[1])
  console.log('The Data API came back from a reconnect with its complete settings.')
}

// tests/fixtures/extension on the upgraded server: its backup, an installation that fails half-way, a repeat, and a restore.
async function withExtension() {
  const envFile = () => path.join(stack, '.env')
  const fixture = ['--extension', path.join(root, 'tests/fixtures/extension')]
  const setup = (extension = fixture) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, ['scripts/setup-linux.mjs', '--stack-dir', stack, '--client-dir', client, ...extension], { cwd: root, encoding: 'utf8' })
    return { status, output: stdout + stderr }
  }
  const done = answer => { if (answer.status !== 0) { console.log(answer.output); reportPulls(); throw Error('Setup with an extension failed') } }
  const refused = (answer, reason) => { assert.notEqual(answer.status, 0); assert.match(answer.output, reason) }
  const running = () => run('docker', ['compose', 'ps', '--services', '--status', 'running'], stack).split('\n')
  // Storage keeps a file's type in an extended attribute, which a plain copy leaves behind.
  const typed = async (route, options) => {
    const { SERVICE_ROLE_KEY: key } = parseEnv(readFileSync(envFile(), 'utf8'))
    const answer = await fetch(origin + '/storage/v1/' + route, { ...options, headers: { apikey: key, Authorization: 'Bearer ' + key, ...options?.headers } })
    check(answer.ok, 'Storage ' + route + ' failed: HTTP ' + answer.status)
    return answer
  }
  let serviceKey
  const present = async runs => {
    await ready(origin + '/auth/v1/health')
    assert.equal((await typed('object/sample/kept')).headers.get('content-type'), 'image/png')
    assert.equal(sql("SELECT public.capabilities()->>'capabilities'"), '["custom_extension", "sample_extension", "collab_files"]')
    assert.deepEqual(await (await fetch(origin + '/functions/v1/sample-extension', { headers: { apikey: config().VITE_SUPABASE_ANON_KEY } })).json(), { greeting: 'hello $5' })
    assert.match(await (await fetch(origin + '/sample/page?t=1')).text(), /Sample extension page/)
    assert.equal(await (await fetch('http://127.0.0.1:8798/')).text(), 'Sample extension service')
    assert.equal(await (await fetch('http://127.0.0.1:8797/')).text(), 'Sample extension container')
    // Generated once: a repeat, an upgrade and a restore keep it.
    const generated = parseEnv(readFileSync(envFile(), 'utf8')).GUGU_SAMPLE_KEY
    assert.equal(generated.length, 64)
    assert.equal(generated, serviceKey ??= generated)
    const api = createClient(origin, config().VITE_SUPABASE_ANON_KEY, { auth: { persistSession: false } })
    assert.equal((await result(api.schema('sample_api').from('runs').select('n'), 'extension schema')).length, runs)
    assert.match(sql("SELECT array_to_string(setconfig, ';') FROM pg_db_role_setting WHERE setrole='authenticator'::regrole AND setdatabase=0"), /pgrst\.db_schemas=[^;]*sample_api/)
    await verify(accounts[1])
    await verifyDocuments(accounts[1])
    await signUpClosed(accounts[1].email)
  }

  const written = () => ['docker-compose.gugu.yml', 'volumes/gugu-files/lds.template.yaml', 'volumes/gugu-files/cds.yaml'].map(name => readFileSync(path.join(stack, name), 'utf8'))
  const community = written()
  refused(setup(), /Set SAMPLE_GREETING/)
  appendFileSync(envFile(), "\nSAMPLE_GREETING='hello $5'\n")
  refused(setup(), /No backup of this server is on record[\s\S]*backup:linux/)
  assert.ok(running().includes('api-gw'), 'A refusal leaves the server running')
  assert.deepEqual(written(), community, 'A refusal changes nothing')
  assert.equal(parseEnv(readFileSync(envFile(), 'utf8')).DISABLE_SIGNUP, 'false', 'A refusal leaves sign-up as it was')
  done(setup([]))
  await verify(accounts[1])

  await typed('bucket', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'sample', name: 'sample', public: false }) })
  await typed('object/sample/kept', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: bytes })
  const backups = mkdtempSync(path.join(path.dirname(stack), 'backups-'))
  const command = ['scripts/backup-linux.mjs', '--stack-dir', stack, '--to', backups]
  const backup = () => execFileSync(process.execPath, command, { cwd: root, stdio: 'inherit' })
  const storage = path.join(stack, 'volumes/storage')
  renameSync(storage, storage + '-elsewhere')
  symlinkSync(storage + '-elsewhere', storage)
  const linked = spawnSync(process.execPath, command, { cwd: root, encoding: 'utf8' })
  unlinkSync(storage)
  renameSync(storage + '-elsewhere', storage)
  refused({ status: linked.status, output: linked.stdout + linked.stderr }, /volumes\/storage is not a directory/)
  // As a terminal does it: the signal reaches the whole process group while the archive is being written.
  const signalled = async signal => {
    const child = spawn(process.execPath, command, { cwd: root, detached: true, stdio: ['ignore', 'pipe', 'inherit'] })
    child.stdout.on('data', text => { if (String(text).includes('Writing the backup')) process.kill(-child.pid, signal) })
    const [code] = await once(child, 'close')
    assert.ok(running().includes('api-gw'), 'The services run again after ' + signal)
    return code
  }
  assert.notEqual(await signalled('SIGINT'), 0)
  assert.deepEqual(readdirSync(backups), [], 'An interrupted backup leaves nothing')
  assert.equal(await signalled('SIGHUP'), 0, 'A closed terminal does not end the backup')
  assert.equal(readdirSync(backups).length, 1)
  await ready(origin + '/auth/v1/health')
  await verify(accounts[1])
  appendFileSync(envFile(), 'SAMPLE_BREAK=1\n')
  refused(setup(), /THE SERVER IS DOWN[\s\S]*run the same command again[\s\S]*told to fail/)
  assert.ok(!running().includes('api-gw'), 'No client reaches a half-installed server')
  writeFileSync(envFile(), readFileSync(envFile(), 'utf8').replace('SAMPLE_BREAK=1\n', 'SAMPLE_SERVICE_BREAK=1\n'))
  refused(setup(), /THE SERVER IS DOWN[\s\S]*Starting gugu-sample/)
  assert.deepEqual(running().filter(name => ['api-gw', 'rest', 'functions'].includes(name)), [], 'No client reaches a server whose extension service is down')
  writeFileSync(envFile(), readFileSync(envFile(), 'utf8').replace('SAMPLE_SERVICE_BREAK=1\n', ''))
  done(setup())
  await present(1)
  const authContainer = () => run('docker', ['compose', 'ps', '-q', 'auth'], stack)
  const signInEnvironment = JSON.parse(run('docker', ['inspect', '--format', '{{json .Config.Env}}', authContainer()]))
  assert.ok(signInEnvironment.includes('GOTRUE_SAMPLE_GREETING=hello $5'), 'The sign-in service has the extension’s settings')
  assert.ok(signInEnvironment.includes('GOTRUE_RATE_LIMIT_EMAIL_SENT=321'), 'A setting of the extension replaces the installer’s own')
  // Once installed, a repeat leaves sign-up as the operator set it.
  const signUp = value => writeFileSync(envFile(), readFileSync(envFile(), 'utf8').replace(/^DISABLE_SIGNUP=.*$/m, 'DISABLE_SIGNUP=' + value))
  signUp('false')
  done(setup())
  // Setup replaced the gateway while this process was blocked, so fetch may still hold a connection to the old one.
  await ready(origin + '/auth/v1/health')
  assert.equal(parseEnv(readFileSync(envFile(), 'utf8')).DISABLE_SIGNUP, 'false', 'A repeat must not close sign-up again')
  const opened = await (await fetch(origin + '/auth/v1/settings', { headers: { apikey: config().VITE_SUPABASE_ANON_KEY } })).json()
  assert.equal(opened.disable_signup, false)
  signUp('true')
  done(setup())
  // Older setups kept the extension schemas only in Compose. Interrupt the upgrade after it replaces
  // that file, recreate the service as an operator might, and read the extension through the gateway.
  const override = path.join(stack, 'docker-compose.gugu.yml')
  const list = setting('pgrst.db_schemas')
  writeFileSync(override, readFileSync(override, 'utf8').replace('PGRST_DB_SCHEMAS: ' + schemaPlaceholder, 'PGRST_DB_SCHEMAS: ' + JSON.stringify(list)))
  sql('ALTER ROLE authenticator RESET pgrst.db_schemas')
  const replaced = spawn(process.execPath, ['scripts/setup-linux.mjs', '--stack-dir', stack, '--client-dir', client, ...fixture], { cwd: root, detached: true, stdio: ['ignore', 'pipe', 'inherit'] })
  // It says this right after it has written the Compose file.
  replaced.stdout.on('data', text => { if (String(text).includes('Starting the Supabase services')) process.kill(-replaced.pid, 'SIGKILL') })
  assert.equal((await once(replaced, 'close'))[1], 'SIGKILL')
  assert.ok(readFileSync(override, 'utf8').includes('PGRST_DB_SCHEMAS: ' + schemaPlaceholder), 'The Compose file was replaced')
  recreateRest()
  await present(3)
  console.log('The extension remained available after an interrupted upgrade from Compose settings.')
  const configured = written()
  // A source that does not fit is refused while people work: a newer database, another start, a release with another text.
  const misfit = (change, undo, reason) => {
    sql(change)
    const before = run('docker', ['compose', 'ps', '--all', '--format', '{{.Service}} {{.ID}} {{.State}}'], stack)
    const answer = setup()
    sql(undo)
    refused(answer, reason)
    assert.match(answer.output, /cannot upgrade this server\. Nothing was changed and no service was stopped/)
    assert.doesNotMatch(answer.output, /SERVER IS DOWN|run the same command again/)
    assert.equal(run('docker', ['compose', 'ps', '--all', '--format', '{{.Service}} {{.ID}} {{.State}}'], stack), before, 'No service was touched')
    assert.deepEqual(written(), configured)
  }
  misfit("INSERT INTO gugu_install.releases(version,digest) VALUES ('20991231000000_later','x')", "DELETE FROM gugu_install.releases WHERE version='20991231000000_later'",
    /20991231000000_later that this source does not know/)
  misfit('UPDATE sample_api.runs SET n=-1 WHERE n=1', 'UPDATE sample_api.runs SET n=1 WHERE n=-1', /started from another baseline/)
  misfit(`UPDATE gugu_install.releases SET digest='x'||digest WHERE version='${releases.at(-1).version}'`,
    `UPDATE gugu_install.releases SET digest=substr(digest,2) WHERE version='${releases.at(-1).version}'`, /differs from source/)
  refused(setup([]), /has an extension installed. Nothing was changed/)
  assert.deepEqual(written(), configured, 'Forgetting the extension changes nothing')
  // The second run installs from what is on the machine: the document service's image is neither built nor fetched again.
  const image = () => run('docker', ['inspect', '--format', '{{.Image}}', run('docker', ['compose', 'ps', '-q', 'gugu-files'], stack)])
  const before = image()
  // A switch the operator turns on by hand is not the extension's to remove.
  sql("INSERT INTO gugu_install.capabilities(name) VALUES ('ai_content_label'), ('mobile_push')")
  done(setup())
  assert.equal(image(), before)
  assert.equal(sql("SELECT count(*) FROM gugu_install.capabilities WHERE name IN ('ai_content_label','mobile_push')"), '2', "Setup keeps the operator's switches")
  sql("DELETE FROM gugu_install.capabilities WHERE name IN ('ai_content_label','mobile_push')")
  await present(4)
  console.log('The extension survived a failed installation and a repeat.')

  backup()
  const file = readdirSync(backups).sort().at(-1), restored = stack + '-restored'
  run('docker', ['compose', 'down', '-v', '--remove-orphans'], stack)
  const restore = to => {
    const { status, stdout, stderr } = spawnSync(process.execPath, ['scripts/restore-linux.mjs', '--from', path.join(backups, file), '--stack-dir', to], { cwd: root, encoding: 'utf8' })
    return { status, output: stdout + stderr }
  }
  refused(restore(stack), /Restore into a new directory/)
  assert.equal(restore(restored).status, 0)
  refused(restore(stack + '-again'), /already has containers or a volume/)
  assert.ok(!existsSync(stack + '-again') && !existsSync(stack + '-again.partial'), 'A refused restore leaves nothing')
  client = path.join(restored, path.relative(stack, client))
  stack = restored
  done(setup())
  await present(5)
  console.log('Restored to a new directory with accounts, messages, files and documents.')

  // A container of the extension takes the API port over, is recognised as its holder on a repeat, and gives it back.
  const publishes = service => run('docker', ['compose', 'ps', '--format', '{{.Ports}}', service], stack).includes(new URL(origin).port + '->')
  appendFileSync(envFile(), 'SAMPLE_TAKES_API_PORT=1\n')
  for (const runs of [6, 7]) {
    done(setup())
    assert.deepEqual(['gugu-web', 'api-gw'].map(publishes), [true, false])
    await present(runs)
  }
  writeFileSync(envFile(), readFileSync(envFile(), 'utf8').replace('SAMPLE_TAKES_API_PORT=1\n', ''))
  done(setup())
  assert.deepEqual(['gugu-web', 'api-gw'].map(publishes), [false, true])
  await present(8)
  console.log('The extension took the API port over and gave it back.')
}

// The old release takes its document service's base image from public.ecr.aws, whose anonymous quota runs out on shared
// runners. Take the same image, by the same digest, from Docker Hub.
const dockerfile = path.join(first, 'services/files/Dockerfile')
const oldDockerfile = readFileSync(dockerfile, 'utf8')
assert.ok(oldDockerfile.includes('public.ecr.aws/docker/library/node:'))
writeFileSync(dockerfile, oldDockerfile.replace('public.ecr.aws/docker/library/', 'docker.io/library/'))
// Use the same Linux entrypoint with the old release's actual installer, migrations and functions.
install(first)
assert.equal(ledger(), String((await import(path.join(first, 'scripts/foundation.mjs'))).releases.length))
assert.equal(config().VITE_SUPABASE_URL,origin)
assert.deepEqual(Object.keys(config()).sort(), [
  'GUGU_RELAY_URL', 'GUGU_SITE_ORIGIN', 'GUGU_SUPABASE_ANON_KEY', 'GUGU_SUPABASE_URL',
  'VITE_GUGU_RELAY_URL', 'VITE_SUPABASE_ANON_KEY', 'VITE_SUPABASE_URL',
])
assert.equal(statSync(path.join(client,'.envs/local.env')).mode & 0o777, 0o600)
assert.equal(statSync(path.join(stack,'.env')).mode & 0o777, 0o600)
assert.equal(sql("SELECT current_user || ':' || rolsuper::text FROM pg_roles WHERE rolname=current_user"),'postgres:false')
// That release's own setup also left the service key in Vault for cleanup. Today's setup, which ran here, does not: put it
// there, so the upgrade below has to replace it.
sql(`SELECT vault.create_secret('${parseEnv(readFileSync(path.join(stack,'.env'),'utf8')).SERVICE_ROLE_KEY}','attachments_gc_key')`)
assert.equal(sql("SELECT count(*) FROM vault.secrets WHERE name IN ('attachments_gc_url','attachments_gc_key')"),'2')
assert.equal(sql("SELECT settings->>'file_max_bytes' FROM chat.file_transfer_limits WHERE scope='global'"),'26214400')
await ready(origin+'/auth/v1/health')
await phoneSignUp(/Phone signups are disabled/)
// An installation made before these settings has the template's values. The upgrade below must still ask for a code.
const envFile = path.join(stack, '.env')
writeFileSync(envFile, readFileSync(envFile, 'utf8').replace(/^(ENABLE_PHONE_(?:SIGNUP|AUTOCONFIRM))=.*$/gm, '$1=true'))
const accounts=[]
const searchPartitions = () => sql("SELECT count(*) FROM pg_inherits WHERE inhparent='chat.message_search_docs'::regclass")
const groupUsage = () => result(accounts[0].client.schema('chat').rpc('file_transfer_group_usage', { p_chat: group, p_as: accounts[0].id }), 'group usage')
const search = async kinds => (await result(accounts[1].client.schema('chat').rpc('message_search_as', { p_chat_id: null, p_query: text, p_kinds: kinds }), 'search')).map(row => row.id)
try {
  accounts.push(await login())
  accounts.push(await login())
  console.log('Two new registrations with six-digit codes.')
  await communicate(...accounts)
  await verify(accounts[1])
  assert.equal((await groupUsage()).limit_bytes, 1024 ** 3)
  const found = [await search(null), await search(['relevance'])]
  assert.ok(found.every(ids => ids.includes(message)), 'The message should be found')
  const partitions = searchPartitions()
  appendFileSync(path.join(client,'.envs/local.env'), 'GUGU_SERVER_DOWNLOAD_BASE=https://packages.example.org/server\n')
  sql(`UPDATE chat.file_transfer_limits SET settings=(settings - 'sign_account_count' - 'storage_warning_percent') || '{"sign_group_count":87}' WHERE scope='global'`)
  appendFileSync(path.join(client,'.envs/local.env'), 'VITE_GUGU_FILES_URL=https://docs.example.org/files\n')
  // An operator's own function, which can change its answer later. That release's own setup then renamed it and put a
  // function in front that adds the document service. Today's setup, which ran here, does not: do it as that one did.
  sql(`CREATE OR REPLACE FUNCTION hooks.capabilities() RETURNS text[]
    LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
      SELECT ARRAY[coalesce(current_setting('gugu.test_extension', true), 'custom_extension')]::text[]
    $$;
    ALTER FUNCTION hooks.capabilities() RENAME TO capabilities_before_files;
    CREATE FUNCTION hooks.capabilities() RETURNS text[] LANGUAGE sql STABLE SET search_path = pg_catalog
    AS $body$ SELECT array_append(array_remove(hooks.capabilities_before_files(), 'collab_files'), 'collab_files') $body$;
    REVOKE ALL ON FUNCTION hooks.capabilities() FROM PUBLIC, anon, authenticated, service_role`)
  // Compose expands what follows a "$" in .env. The password the database got is the one without it.
  const password = readFileSync(envFile, 'utf8').match(/^POSTGRES_PASSWORD=.*$/m)[0]
  writeFileSync(envFile, readFileSync(envFile, 'utf8').replace(password, () => password + '$GUGU_TEST_UNSET'))
  const stops = (args, reason) => {
    assert.throws(() => execFileSync(process.execPath, ['scripts/setup-linux.mjs', '--stack-dir', stack, '--client-dir', client, ...args], { cwd: root, stdio: 'pipe' }), reason)
    recreateRest()
  }
  // An upgrade that stops early, or fails among its releases, leaves the server as people use it, also for whoever then recreates its services.
  stops(['--api-port', String(port + 2)], /--api-port differs/)
  await verify(accounts[1])
  const last = releases.at(-3).version
  sql(`ALTER TABLE gugu_install.releases ADD CONSTRAINT test_stops_here CHECK (version <= '${last}' OR version='foundation-v1')`)
  stops([], /test_stops_here/)
  sql('ALTER TABLE gugu_install.releases DROP CONSTRAINT test_stops_here')
  assert.notEqual(ledger(), String(releases.length))
  await verify(accounts[1])
  console.log('An upgrade that stopped twice left the server in use.')
  for (const next of ['upgrade','re-run']) {
    install(root)
    assert.equal(ledger(),String(releases.length))
    // Only a package names the clients a server supports. A checkout takes back what an earlier one declared.
    assert.equal(sql("SELECT public.capabilities()->>'max_client_version'"), '')
    sql("INSERT INTO gugu_install.client_version (version) VALUES ('1.2.3') ON CONFLICT (singleton) DO NOTHING")
    assert.equal(sql("SELECT settings->>'sign_group_count' FROM chat.file_transfer_limits WHERE scope='global'"),'87')
    assert.equal(sql("SELECT settings->>'sign_account_count' FROM chat.file_transfer_limits WHERE scope='global'"),'100')
    assert.equal(config().GUGU_SERVER_DOWNLOAD_BASE, 'https://packages.example.org/server')
    console.log(next, 'preserved the custom limit and client settings and filled the missing limit.')
    await verify(accounts[1])
    // Asked after verify: a POST is not retried over a socket the restart closed.
    assert.equal((await groupUsage()).warning, false)
    assert.deepEqual([await search(null), await search(['relevance'])], found)
    assert.equal(searchPartitions(), partitions, 'An installed server keeps its search partitions')
    // What the running processes have, which an upgrade of an older installation has to change too.
    assert.equal(sql('SHOW max_files_per_process'), '700')
    assert.match(run('docker', ['compose', 'exec', '-T', 'realtime', 'sh', '-c',
      'for p in /proc/[0-9]*; do [ "$(cat $p/comm)" = beam.smp ] && grep "open files" $p/limits; done; true'], stack), /^Max open files\s+65536\s/)
    await verifyDocuments(accounts[1])
    // This stack has both key pairs. Its functions read the older one (_shared/project-keys.ts).
    assert.ok(parseEnv(readFileSync(envFile, 'utf8')).SUPABASE_PUBLISHABLE_KEY, 'The stack should have a publishable key too')
    const info = await (await fetch(origin + '/functions/v1/server-info')).json()
    assert.ok(info.service === 'gugu' && info.anonKey === config().VITE_SUPABASE_ANON_KEY, 'server-info should give the stack\'s anon key')
    // The first install left the service key in Vault. Cleanup now runs for the database's own key only.
    const gcKey = sql("SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name='attachments_gc_key'")
    const gc = key => fetch(origin + '/functions/v1/attachments/gc', { method: 'POST', headers: { authorization: 'Bearer ' + key }, body: '{}' })
    assert.match(gcKey, /^[0-9a-f]{64}$/)
    assert.equal((await gc(gcKey)).status, 200)
    assert.equal((await gc(parseEnv(readFileSync(envFile, 'utf8')).SERVICE_ROLE_KEY)).status, 401)
    // The job's request, its key included, waits in pg_net's queue. A signed-in account reaches neither that nor Vault.
    for (const [schema, table] of [['net', 'http_request_queue'], ['vault', 'decrypted_secrets']])
      assert.equal((await accounts[1].client.schema(schema).from(table).select('*')).error?.code, 'PGRST106')
    await ready(origin+'/auth/v1/health')
    // Phone sign-in stays on as configured, with no SMS provider to deliver the code.
    await phoneSignUp(/Unable to get SMS provider/)
    assert.equal(config().VITE_GUGU_FILES_URL, 'https://docs.example.org/files')
    // The operator's function has its name back, alone, and its answer still changes with its setting.
    assert.equal(sql("SELECT string_agg(proname, ',') FROM pg_proc WHERE pronamespace='hooks'::regnamespace AND proname LIKE 'capabilities%'"), 'capabilities')
    assert.equal(sql("SELECT public.capabilities()->>'capabilities'"), '["custom_extension", "collab_files"]')
    assert.equal(sql("SET gugu.test_extension = 'another_extension'; SELECT public.capabilities()->>'capabilities'"), '["another_extension", "collab_files"]')
  }
  // Half an OSS configuration is refused by name, and a complete one cannot take over a server that holds files.
  const local = readFileSync(envFile, 'utf8')
  const override = () => readFileSync(path.join(stack, 'docker-compose.gugu.yml'), 'utf8')
  const before = override()
  appendFileSync(envFile, '\nOSS_BUCKET=files\n')
  stops([], /Missing or invalid: OSS_REGION, OSS_ENDPOINT_INTERNAL[\s\S]*CDN_AUTH_TTL_SECONDS/)
  appendFileSync(envFile, ['OSS_REGION', 'OSS_ENDPOINT_INTERNAL', 'OSS_ENDPOINT_PUBLIC', 'OSS_ACCESS_KEY_ID', 'OSS_ACCESS_KEY_SECRET',
    'CDN_DOMAIN', 'CDN_AUTH_KEY_PRIMARY'].map(name => name + '=example\n').join('') + 'CDN_AUTH_TTL_SECONDS=1800\n')
  const refusal = (...args) => {
    const { stdout, stderr } = spawnSync(process.execPath, ['scripts/setup-linux.mjs', '--stack-dir', stack, '--client-dir', client, ...args], { cwd: root, encoding: 'utf8' })
    assert.doesNotMatch(stdout + stderr, /SERVER IS DOWN/)
    return stdout + stderr
  }
  // What the configuration alone refuses is refused before any service stops.
  const early = refusal('--api-port', String(port + 2))
  assert.match(early, /--api-port differs/)
  assert.doesNotMatch(early, /Stopping the services/)
  // The services are stopped to look at the files, and a refusal starts them again.
  assert.match(refusal(), /Stopping the services while the file store changes[\s\S]*already keeps files in its own storage/)
  const up = run('docker', ['compose', 'ps', '--services', '--status', 'running'], stack).split('\n')
  for (const service of ['api-gw', 'functions', 'rest', 'gugu-files']) assert.ok(up.includes(service), service + ' runs again after a refusal')
  recreateRest()
  assert.equal(override(), before, 'A refusal changes nothing')
  writeFileSync(envFile, local)
  await verify(accounts[1])
  writeFileSync(envFile, readFileSync(envFile, 'utf8').replace('$GUGU_TEST_UNSET', ''))
  await reconnects()
  await withExtension()
} finally {
  for (const user of accounts) check(!(await user.client.auth.signOut({scope:'global'})).error, 'Sign out failed')
}
