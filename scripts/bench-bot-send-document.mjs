// Measures bot-api sendDocument through a local stack's Kong and edge runtime (`supabase functions serve`, the same
// worker limits the CLI's main service sets), with the project's Supabase Storage as the attachments store:
//   one document near the cap with Content-Length; one of exactly the cap; one sent chunked (no Content-Length); one throttled; N near the cap at
//   once; one over the cap, chunked (413 while it streams); and a chunked PUT straight to Storage (no Content-Length).
// For each: HTTP status, wall clock, and the edge container's anonymous memory (peak over idle) and CPU time (cgroup
// counters, sampled every 250 ms inside the container). Edge log lines about worker limits are reported as they are.
//   node scripts/bench-bot-send-document.mjs <db url> <api url> <service role key> <edge container> [parallel=4]
// It commits a fixture (an account, a group, a bot, the global file settings, the attachments bucket's limit) and puts
// the settings and the bucket limit back at the end.
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import pg from 'pg'

const [dbUrl, api, serviceKey, edge, parallelArg] = process.argv.slice(2)
if (!dbUrl || !api || !serviceKey || !edge) throw new Error('usage: <db url> <api url> <service role key> <edge container> [parallel]')
const parallel = Number(parallelArg ?? 4)
const CAP = 50 * 1024 * 1024
const NEAR = CAP - 64 * 1024
const dir = path.join(tmpdir(), 'bench-bot-send-document-' + process.pid)
mkdirSync(dir, { recursive: true })
const near = path.join(dir, 'near.bin'), exact = path.join(dir, 'exact.bin'), over = path.join(dir, 'over.bin')
writeFileSync(near, randomBytes(NEAR))
writeFileSync(exact, randomBytes(CAP))
writeFileSync(over, randomBytes(CAP + 1))

const db = new pg.Client({ connectionString: dbUrl }); await db.connect()
const settingsBefore = (await db.query("SELECT settings FROM chat.file_transfer_limits WHERE scope='global' AND scope_id='*'")).rows[0]?.settings
const bucketBefore = (await db.query("SELECT file_size_limit FROM storage.buckets WHERE id='attachments'")).rows[0].file_size_limit
const owner = randomUUID(), group = randomUUID()
const results = { cap_bytes: CAP, near_bytes: NEAR, parallel, runs: [] }
let sampler
try {
  await db.query(`INSERT INTO auth.users(id,aud,role,email,created_at,updated_at) VALUES($1,'authenticated','authenticated',$2,now(),now())`,
    [owner, `${owner}@bench.invalid`])
  await db.query("INSERT INTO chat.chats(id,kind,name,creator_user_id) VALUES($1,'group','Bench',$2)", [group, owner])
  await db.query("INSERT INTO chat.chat_members(chat_id,user_id,role) VALUES($1,$2,'owner')", [group, owner])
  // Production's file_max_bytes (256 MiB); the bot cap is then 50 MB. A Supabase Storage store signs uploads for 2 hours.
  await db.query(`INSERT INTO chat.file_transfer_limits(scope,scope_id,settings) VALUES('global','*',$1)
    ON CONFLICT(scope,scope_id) DO UPDATE SET settings=EXCLUDED.settings`, [{ inventory_ready: true,
    storage_global_bytes: 1e13, storage_account_bytes: 1e13, storage_group_bytes: 1e13,
    download_global_bytes: 1e13, download_account_bytes: 1e13, download_group_bytes: 1e13,
    upload_permit_seconds: 7200, upload_edge_seconds: 400, upload_sign_seconds: 900, upload_inflight_seconds: 600,
    sign_window_seconds: 60, sign_account_count: 100, sign_group_count: 100, download_log_window_seconds: 3600,
    download_log_since: '2000-01-01T00:00:00Z', file_max_bytes: 268435456 }])
  await db.query("UPDATE storage.buckets SET file_size_limit=$1 WHERE id='attachments'", [CAP])
  await db.query('BEGIN')
  await db.query("SELECT set_config('request.jwt.claims',$1,true), set_config('role','authenticated',true)", [JSON.stringify({ sub: owner, role: 'authenticated' })])
  const bot = (await db.query("SELECT * FROM identity.create_group_bot($1,'Bench')", [group])).rows[0]
  await db.query('COMMIT')
  const chat = String((await db.query('SELECT public_id FROM chat.chats WHERE id=$1', [group])).rows[0].public_id)
  const url = `${api}/functions/v1/bot-api/bot${bot.token}/sendDocument`

  // 250 ms samples of the edge container's cgroup: anonymous memory (bytes) and CPU usage (µs).
  const samples = []
  sampler = spawn('docker', ['exec', edge, 'sh', '-c',
    'while :; do a=$(grep "^anon " /sys/fs/cgroup/memory.stat); c=$(grep "^usage_usec" /sys/fs/cgroup/cpu.stat); echo "$a $c"; sleep 0.25; done'])
  sampler.stdout.on('data', (chunk) => {
    for (const line of String(chunk).split('\n')) {
      const m = /^anon (\d+) usage_usec (\d+)/.exec(line.trim())
      if (m) samples.push({ at: Date.now(), anon: Number(m[1]), cpu: Number(m[2]) })
    }
  })
  const settle = (ms) => new Promise((r) => setTimeout(r, ms))
  const curl = (file, extra = []) => new Promise((resolve) => {
    const out = path.join(dir, randomUUID() + '.json')
    const args = ['-sS', '-o', out, '-w', '%{http_code} %{time_total} %{size_upload}', ...extra,
      '-F', `chat_id=${chat}`, '-F', 'to_user_ids=[]', '-F', `document=@${file};type=application/octet-stream`, url]
    const child = spawn('curl', args)
    let written = ''
    child.stdout.on('data', (c) => { written += c })
    child.on('close', () => {
      const [status, seconds, uploaded] = written.trim().split(' ')
      let body = null
      try { body = JSON.parse(execFileSync('cat', [out], { encoding: 'utf8' })) } catch { /* no body */ }
      resolve({ status: Number(status), seconds: Number(seconds), uploaded_bytes: Number(uploaded),
        description: body?.ok ? undefined : body?.description, limit_bytes: body?.limit_bytes })
    })
  })
  const logSince = () => new Date().toISOString()
  async function run(name, requests) {
    await settle(1500)
    const idle = samples.at(-1)
    const since = logSince()
    const started = Date.now()
    const answers = await Promise.all(requests.map((r) => r()))
    const wall = (Date.now() - started) / 1000
    await settle(600)
    const during = samples.filter((s) => s.at >= started)
    const peak = Math.max(...during.map((s) => s.anon))
    const logs = execFileSync('docker', ['logs', '--since', since, edge], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    const limitLines = logs.split('\n').filter((l) => /cpu|wall ?clock|memory|limit|terminat|retire|shutdown|error|546/i.test(l))
    const entry = { name, n: requests.length, wall_seconds: wall, answers,
      edge_anon_idle_mb: +(idle.anon / 1048576).toFixed(1), edge_anon_peak_mb: +(peak / 1048576).toFixed(1),
      edge_anon_peak_over_idle_mb: +((peak - idle.anon) / 1048576).toFixed(1),
      edge_cpu_seconds: +((during.at(-1).cpu - idle.cpu) / 1e6).toFixed(2), edge_limit_log_lines: limitLines.slice(0, 20) }
    results.runs.push(entry)
    console.log(JSON.stringify(entry))
  }

  await settle(2000)
  await run('warm-up (64 KiB)', [() => { writeFileSync(path.join(dir, 'small.bin'), randomBytes(65536)); return curl(path.join(dir, 'small.bin')) }])
  await run('one near-cap document, Content-Length', [() => curl(near)])
  await run('one document of exactly the cap, Content-Length', [() => curl(exact)])
  await run('one near-cap document, chunked (no Content-Length)', [() => curl(near, ['-H', 'Transfer-Encoding: chunked'])])
  await run('one near-cap document, throttled to 2 MB/s', [() => curl(near, ['--limit-rate', '2M'])])
  await run(`${parallel} near-cap documents at once`, Array.from({ length: parallel }, () => () => curl(near)))
  await run(`${parallel * 2} near-cap documents at once`, Array.from({ length: parallel * 2 }, () => () => curl(near)))
  for (let round = 1; round <= 3; round++) {
    await run(`round ${round}: ${parallel} near-cap documents at once`, Array.from({ length: parallel }, () => () => curl(near)))
  }
  await run('over the cap by one byte, chunked', [() => curl(over, ['-H', 'Transfer-Encoding: chunked'])])
  await run('over the cap by one byte, Content-Length', [() => curl(over)])

  // Storage itself: a streamed PUT with no Content-Length.
  const probe = `bench/${randomUUID()}`
  const put = execFileSync('curl', ['-sS', '-o', '/dev/null', '-w', '%{http_code}', '-X', 'POST', '-H', 'Transfer-Encoding: chunked',
    '-H', `authorization: Bearer ${serviceKey}`, '-H', `apikey: ${serviceKey}`, '-H', 'content-type: application/octet-stream',
    '--data-binary', `@${near}`, `${api}/storage/v1/object/attachments/${probe}`], { encoding: 'utf8' })
  const stored = (await db.query("SELECT (metadata->>'size')::bigint AS size FROM storage.objects WHERE bucket_id='attachments' AND name=$1", [probe])).rows[0]
  results.storage_chunked_put = { status: Number(put), stored_size: stored ? Number(stored.size) : null, sent_size: NEAR }
  console.log(JSON.stringify({ storage_chunked_put: results.storage_chunked_put }))
  results.sent_messages = Number((await db.query('SELECT count(*) FROM chat.messages WHERE sender_user_id=$1', [bot.agent_user_id])).rows[0].count)
  console.log(JSON.stringify({ sent_messages: results.sent_messages }))
} finally {
  sampler?.kill()
  await db.query('ROLLBACK').catch(() => {})
  await db.query('RESET ROLE')
  if (settingsBefore) await db.query("UPDATE chat.file_transfer_limits SET settings=$1 WHERE scope='global' AND scope_id='*'", [settingsBefore])
  else await db.query("DELETE FROM chat.file_transfer_limits WHERE scope='global' AND scope_id='*'")
  await db.query("UPDATE storage.buckets SET file_size_limit=$1 WHERE id='attachments'", [bucketBefore])
  await db.end()
  rmSync(dir, { recursive: true, force: true })
  writeFileSync(process.env.BENCH_OUT ?? '/dev/null', JSON.stringify(results, null, 1))
}
