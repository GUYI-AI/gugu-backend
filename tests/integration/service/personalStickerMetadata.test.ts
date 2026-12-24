import { randomUUID } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { createClient } from '@supabase/supabase-js'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'

// Canonical synthetic PNGs, including a large valid uncompressed image for byte limits.
function png(pixel: number, large = false) {
  const width = large ? 256 : 1, height = large ? 255 : 1
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  const rows = Buffer.alloc(height * (width * 4 + 1))
  for (let y = 0; y < height; y++) rows.fill(pixel, y * (width * 4 + 1) + 1, (y + 1) * (width * 4 + 1))
  function chunk(tag: string, data: Buffer) {
    const body = Buffer.concat([Buffer.from(tag), data])
    let crc = 0xffffffff
    for (const byte of body) {
      crc ^= byte
      for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
    }
    const prefix = Buffer.alloc(4), checksum = Buffer.alloc(4)
    prefix.writeUInt32BE(data.length)
    checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0)
    return Buffer.concat([prefix, body, checksum])
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: large ? 0 : 6 })), chunk('IEND', Buffer.alloc(0))])
}
const thumbnail = png(0)
function item(pixel = 1, large = false) {
  return { id: randomUUID(), name: 'Fixture sticker', tags: [], picture_type: 'image/png', picture_b64: png(pixel, large).toString('base64'),
    thumbnail_type: 'image/png', thumbnail_b64: thumbnail.toString('base64') }
}

const url = process.env.GUGU_INTEGRATION_SUPABASE_URL ?? ''
const anon = process.env.VITE_SUPABASE_ANON_KEY ?? ''
const database = process.env.GUGU_INTEGRATION_DATABASE_URL ?? ''
const options = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } }
const ids: string[] = [], tokens: string[] = []
let admin: ReturnType<typeof createClient>, db: pg.Client
let secondDeviceToken: string
async function signIn(email: string, password: string) {
  const signed = await createClient(url, anon, options).auth.signInWithPassword({ email, password })
  if (signed.error || !signed.data.session) throw Error('Failed to sign in synthetic sticker principal')
  return signed.data.session.access_token
}
async function request(token: string, name: string, args: Record<string, unknown>) {
  return fetch(`${url}/rest/v1/rpc/${name}`, { method: 'POST', headers: { apikey: anon, authorization: `Bearer ${token}`,
    'content-profile': 'identity', 'content-type': 'application/json' }, body: JSON.stringify(args) })
}
async function rpc(token: string, name: string, args: Record<string, unknown> = {}) {
  const response = await request(token, name, args)
  const body = await response.text()
  expect(response.status, body).toBe(200)
  return JSON.parse(body)
}
const owner = (name: string, args: Record<string, unknown> = {}) => rpc(tokens[0]!, name, args)
const remove = (id: string, revision: number) => owner('remove_my_sticker', { p_id: id, p_revision: revision })

beforeAll(async () => {
  const api = new URL(url), pgUrl = new URL(database)
  if (api.hostname !== '127.0.0.1' || pgUrl.hostname !== '127.0.0.1' || Number(pgUrl.port) !== Number(api.port) + 1) {
    throw Error('Disposable loopback fixture only')
  }
  admin = createClient(url, process.env.GUGU_INTEGRATION_SERVICE_ROLE_KEY ?? '', options)
  db = new pg.Client({ connectionString: database })
  await db.connect()
  for (let index = 0; index < 2; index++) {
    const email = `${randomUUID()}@example.invalid`, password = randomUUID() + randomUUID()
    const created = await admin.auth.admin.createUser({ email, password, email_confirm: true })
    if (created.error || !created.data.user) throw Error('Failed to create synthetic sticker principal')
    ids.push(created.data.user.id)
    tokens.push(await signIn(email, password))
    if (index === 0) secondDeviceToken = await signIn(email, password)
  }
})
beforeEach(async () => {
  await db.query('DELETE FROM identity.personal_stickers WHERE user_id=ANY($1::text[])', [ids])
  await db.query('DELETE FROM identity.sticker_import_receipts WHERE user_id=ANY($1::text[])', [ids])
})
afterAll(async () => {
  try {
    for (const id of ids) expect((await admin.auth.admin.deleteUser(id)).error).toBeNull()
  } finally { await db?.end() }
})

it('searches all metadata with ranked terms and preserves it through the old edit RPC', async () => {
  const entry = { ...item(), name: '猫猫', tags: ['晚安'], description: '摇摇尾巴', search_terms: ['下班啦'],
    usage_scenarios: ['开会结束'], image_text: '摸鱼成功' }
  const other = { ...item(2), name: '摸鱼成功' }
  expect(await owner('import_my_sticker_batch', { p_items: [entry, other] })).toMatchObject([{ status: 'imported' }, { status: 'imported' }])
  expect(await owner('update_my_sticker', { p_id: entry.id, p_revision: 1, p_name: '猫咪', p_tags: ['晚安'], p_collection: null, p_favorite: true })).toBe('ok')
  for (const term of ['猫咪','晚安','尾巴','下班','开会','摸鱼']) {
    const results = await owner('search_my_stickers', { p_terms: [term] })
    expect(results.find((result: { id: string }) => result.id === entry.id)).toEqual({ id: entry.id, name: '猫咪',
      description: '摇摇尾巴', usage_scenarios: ['开会结束'], revision: 2 })
  }
  expect(await owner('search_my_stickers', { p_terms: ['摸鱼','下班'], p_limit: 1 })).toMatchObject([{ id: entry.id }])
  expect(await owner('patch_my_sticker', { p_id: entry.id, p_revision: 2, p_patch: { image_text: '新的图中文字' } })).toMatchObject({ status: 'ok', revision: 3 })
  expect(await owner('patch_my_sticker', { p_id: entry.id, p_revision: 2, p_patch: { name: '过期改名' } })).toMatchObject({ status: 'conflict', revision: 3 })
  expect(await owner('patch_my_sticker', { p_id: entry.id, p_revision: 3, p_patch: { description: 'x'.repeat(513) } })).toMatchObject({ status: 'invalid' })
  const active = (await owner('list_my_sticker_page', { p_view: 'favorite' })).items[0]
  expect(active).toMatchObject({ id: entry.id, thumbnail_b64: entry.thumbnail_b64, favorite: true })
  expect(await owner('read_my_sticker', { p_id: entry.id })).toMatchObject({ description: '摇摇尾巴',
    search_terms: ['下班啦'], usage_scenarios: ['开会结束'], image_text: '新的图中文字' })
  expect(await owner('read_my_sticker', { p_id: other.id })).toMatchObject({ description: '',
    search_terms: [], usage_scenarios: [], image_text: '' })
})

it('serializes exact SHA duplicates across two real logins and isolates two owners', async () => {
  const a = item(), b = item()
  const [left, right] = await Promise.all([owner('import_my_sticker_batch', { p_items: [a] }),
    rpc(secondDeviceToken, 'import_my_sticker_batch', { p_items: [b] })])
  const outcomes = [...left, ...right]
  expect(outcomes.map(result => result.status).sort()).toEqual(['duplicate', 'imported'])
  const winner = outcomes.find(result => result.status === 'imported')
  expect(outcomes.find(result => result.status === 'duplicate').existing_id).toBe(winner.id)
  expect(await owner('import_my_sticker_batch', { p_items: [item(2)] })).toMatchObject([{ status: 'imported' }])
  expect(await rpc(tokens[1]!, 'read_my_sticker', { p_id: winner.id })).toBeNull()
  expect(await rpc(tokens[1]!, 'search_my_stickers', { p_terms: ['Fixture'] })).toEqual([])
  expect(await rpc(tokens[1]!, 'remove_my_sticker', { p_id: winner.id, p_revision: 1 })).toBe('missing')
  expect(await remove(winner.id, 1)).toBe('ok')
  expect(await rpc(tokens[1]!, 'read_my_sticker', { p_id: winner.id })).toBeNull()
  const denied = await request(anon, 'search_my_stickers', { p_terms: ['Fixture'] })
  expect(denied.ok).toBe(false)
  await denied.body?.cancel()
})

it('hard-deletes and allows a fresh import of an in-memory snapshot with all metadata', async () => {
  const metadata = { description: '摇摇尾巴', search_terms: ['下班啦'], usage_scenarios: ['摸鱼'], image_text: '早上好' }
  const entry = { ...item(), ...metadata, tags: ['猫'] }
  expect(await owner('import_my_sticker_batch', { p_items: [entry] })).toMatchObject([{ status: 'imported' }])
  const listed = (await owner('list_my_sticker_page')).items[0]
  const snapshot = await owner('read_my_sticker', { p_id: entry.id })
  expect(snapshot).toMatchObject({ ...metadata, picture_b64: entry.picture_b64, picture_type: entry.picture_type })
  expect(await remove(entry.id, 2)).toBe('conflict')
  expect(await remove(entry.id, 1)).toBe('ok')
  expect(await remove(entry.id, 1)).toBe('missing')
  expect((await db.query('SELECT 1 FROM identity.personal_stickers WHERE user_id=$1 AND id=$2', [ids[0], entry.id])).rowCount).toBe(0)
  expect(await owner('read_my_sticker', { p_id: entry.id })).toBeNull()
  expect((await owner('list_my_sticker_page')).items).toEqual([])
  expect(await owner('search_my_stickers', { p_terms: ['下班'] })).toEqual([])
  expect(await owner('sticker_library_overview')).toMatchObject({ count: 0, bytes: 0 })
  expect(await owner('import_my_sticker_batch', { p_items: [entry] })).toMatchObject([{ status: 'imported' }]) // receipt replay, not a new write
  expect(await owner('read_my_sticker', { p_id: entry.id })).toBeNull()
  const reimport = { ...snapshot, id: randomUUID(), tags: listed.tags, collection_id: listed.collection_id,
    thumbnail_b64: listed.thumbnail_b64, thumbnail_type: listed.thumbnail_type }
  expect(await owner('import_my_sticker_batch', { p_items: [reimport] })).toMatchObject([{ id: reimport.id, status: 'imported' }])
  expect(await owner('read_my_sticker', { p_id: reimport.id })).toMatchObject({ ...metadata, name: entry.name, picture_b64: entry.picture_b64 })
  expect((await owner('list_my_sticker_page')).items[0]).toMatchObject({ id: reimport.id, tags: entry.tags })
})

it('continues to enforce the 24 MiB quota through the same import RPC', async () => {
  const picture = png(2, true), count = Math.floor(25165824 / (picture.length + thumbnail.length))
  // Seed only this synthetic owner's existing pictures to exercise the byte cap without many HTTP round trips.
  await db.query(`INSERT INTO identity.personal_stickers (user_id,id,name,picture,picture_type,thumbnail,thumbnail_type)
    SELECT $1,gen_random_uuid(),'Limit fixture',$2,'image/png',$3,'image/png' FROM generate_series(1,$4::integer)`,
    [ids[0], picture, thumbnail, count])
  expect(count).toBeLessThan(240)
  expect(await owner('import_my_sticker_batch', { p_items: [item(1, true)] })).toMatchObject([{ status: 'full' }])
})
