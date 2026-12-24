// 鉴权:谁(验 JWT)+ 能不能进这个文件(files_api.open_grant,判据是 chat.files_authorize)。
//
// 凭证从哪来(真源 §2.2):
//   · WebSocket:子协议。客户端提供 ['gugu-files.v1', 'bearer.<JWT>'],服务端取 bearer. 那一项验签,回应 gugu-files.v1。
//     浏览器与 WebView 的 WebSocket 设不了 Authorization 头;query 参数会进访问日志 —— ❌ 接受。
//   · HTTP(/files):Authorization: Bearer <JWT>;agent 另带 X-Gugu-As-Agent: <agentId>。
// 判据只有一处:库里的 chat.files_authorize,服务经 files_api.open_grant 调它(资格走 chat.is_acting_as,可见域同 workspace_item_for)。
// 不是成员与不存在一律 not-found,不泄露条目存不存在。

import * as jose from 'jose'

export const SUBPROTOCOL = 'gugu-files.v1'
const BEARER_PREFIX = 'bearer.'
const AS_PREFIX = 'as.'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const isUuid = (/** @type {unknown} */ value) => typeof value === 'string' && UUID.test(value)

/** 拒绝:reason 原样给客户端(WebSocket 的认证失败原因 / HTTP 的 error 字段),status 给 HTTP。 */
export class Denied extends Error {
  /** @param {string} reason @param {number} [status] @param {Record<string, unknown>} [extra] more fields of the answer */
  constructor(reason, status = 404, extra = undefined) {
    super(reason)
    this.reason = reason
    this.status = status
    this.extra = extra
  }
}

/** @param {string | null | undefined} header Sec-WebSocket-Protocol 的原值 */
export function offeredProtocols(header) {
  if (!header) return []
  return header.split(',').map((p) => p.trim()).filter(Boolean)
}

/**
 * 从子协议里取令牌。必须同时提供 gugu-files.v1:否则我们回应不了一个客户端认得的子协议,浏览器会直接断开。
 * @param {string[]} offered
 */
export function bearerFromProtocols(offered) {
  if (!offered.includes(SUBPROTOCOL)) return null
  const entry = offered.find((p) => p.startsWith(BEARER_PREFIX))
  return entry ? entry.slice(BEARER_PREFIX.length) : null
}

/**
 * 以哪个 agent 的身份:子协议 `as.<agentId>`,没有就是令牌主人本人。和 HTTP 的 `X-Gugu-As-Agent` 同一个判据,
 * 交给 authorizeItem(不是合法 id、不是自己的 agent、agent 不在群里,一律 not-found)。
 * 一条连接只有一个身份:给了两个、或者给了空的,都拒。
 * @param {string[]} offered @returns {string | null}
 */
export function asAgentFromProtocols(offered) {
  const entries = offered.filter((p) => p.startsWith(AS_PREFIX))
  if (entries.length === 0) return null
  const id = entries[0].slice(AS_PREFIX.length)
  if (entries.length > 1 || !id) throw new Denied('not-found')
  return id
}

/** @param {string | null | undefined} header */
export function bearerFromAuthorization(header) {
  const m = /^Bearer\s+(\S+)$/i.exec(header ?? '')
  return m ? m[1] : null
}

/**
 * The platform's key set: the very set the edge functions verify with (their SUPABASE_JWKS): the sign-in keys (EC, public
 * half only) and, while the project still has one, its legacy symmetric key (oct), which signs the HS256 service key.
 * One set, one verifier: a token is checked by the member of the set its header names, an ES256 one by an EC key, an HS256
 * one by an oct key, never by any key outside the set. When the project goes asymmetric-only the set simply stops holding
 * an oct key and HS256 tokens stop verifying; nothing here changes.
 * jose's local key set refuses symmetric algorithms, so the oct members are picked here, by the same rules jose applies to
 * the others (kty, kid when the token names one, alg when the key names one, use, key_ops).
 * @param {{ keys: jose.JWK[] }} set
 * @returns {jose.JWTVerifyGetKey}
 */
function keySet(set) {
  if (!set || !Array.isArray(set.keys) || set.keys.length === 0) throw new Error('the key set has no keys')
  const oct = set.keys.filter((k) => k.kty === 'oct')
  const asymmetric = set.keys.filter((k) => k.kty !== 'oct')
  const local = asymmetric.length ? jose.createLocalJWKSet({ keys: asymmetric }) : null
  /** @type {Map<jose.JWK, Promise<jose.CryptoKey | Uint8Array>>} */
  const imported = new Map()
  return async (header, token) => {
    if (header.alg !== 'HS256') {
      if (!local) throw new Error('no asymmetric key in the set')
      return local(header, token)
    }
    const usable = oct.filter((k) => (header.kid === undefined || k.kid === header.kid) && (k.alg === undefined || k.alg === 'HS256')
      && (k.use === undefined || k.use === 'sig') && (k.key_ops === undefined || k.key_ops.includes('verify')))
    if (usable.length !== 1) throw new Error(`${usable.length} symmetric keys in the set match`)
    const jwk = usable[0]
    if (!imported.has(jwk)) imported.set(jwk, jose.importJWK(jwk, 'HS256'))
    return /** @type {Promise<jose.CryptoKey | Uint8Array>} */ (imported.get(jwk))
  }
}

/**
 * Who is calling: a signed-in user (role authenticated, sub = the user, iss = FILES_JWT_ISSUER when set), or, on a read
 * that names whom it reads as (`readAs`: `GET /:id` with X-Gugu-As-Agent), a server holding the project's service key
 * (role service_role, signed by a key of the same set) reading as that user: bot-api, a group bot's download, names the bot.
 * Such a read is that user's own (userId = them), so chat.files_authorize decides it as it decides theirs: one rule.
 * The service key opens nothing else: no write, no WebSocket, no read that names no one.
 * The key set is the platform's (`jwks`, FILES_JWKS_FILE) or one it publishes (`jwksUrl`, FILES_JWKS_URL): exactly one.
 * A published set holds public keys only, so with it the HS256 service key does not verify.
 * @typedef {{ userId: string, exp: number, sessionId: string | null }} Identity
 * @param {{ jwks: { keys: jose.JWK[] } | null, jwksUrl: string | null, jwtIssuer: string | null }} options
 * @returns {(token: string | null, readAs?: string | null) => Promise<Identity>}
 */
export function createVerifier({ jwks, jwksUrl, jwtIssuer }) {
  if ((jwks == null) === (jwksUrl == null)) throw new Error('one key set: jwks (FILES_JWKS_FILE) or jwksUrl (FILES_JWKS_URL), exactly one')
  const keys = jwks ? keySet(jwks)
    : jose.createRemoteJWKSet(new URL(/** @type {string} */ (jwksUrl)), { cooldownDuration: 30_000, cacheMaxAge: 10 * 60_000 })
  const options = { requiredClaims: ['exp'], algorithms: ['ES256', 'RS256', 'EdDSA', 'HS256'] }
  return async (token, readAs = null) => {
    if (!token) throw new Denied('bad-credential', 401)
    /** @type {jose.JWTPayload} */
    let payload
    try {
      ;({ payload } = await jose.jwtVerify(token, keys, options))
    } catch {
      throw new Denied('bad-credential', 401)
    }
    if (payload.role === 'service_role' && readAs !== null) {
      return { userId: readAs, exp: /** @type {number} */ (payload.exp), sessionId: null }
    }
    // The issuer names the sign-in server (GoTrue); the service key is the project's, not one it issued.
    if (payload.role !== 'authenticated' || !isUuid(payload.sub) || (jwtIssuer && payload.iss !== jwtIssuer)) {
      throw new Denied('bad-credential', 401)
    }
    return { userId: /** @type {string} */ (payload.sub), exp: /** @type {number} */ (payload.exp),
      sessionId: isUuid(payload.session_id) ? /** @type {string} */ (payload.session_id) : null }
  }
}

/**
 * @typedef {object} Grant
 * @property {string} chatId
 * @property {number} epoch
 * @property {string} contentType
 * @property {string} kind
 * @property {string} actorId   本人,或以其身份行事的 agent
 * @property {string} actorName
 * @property {boolean} sessionRequired
 * @property {boolean} readOnly  the file's content never changes (decided when it was made): open to read, never to write
 */

/**
 * @param {import('pg').Pool} pool
 * @param {string} itemId
 * @param {string} userId  验过的 JWT sub
 * @param {string | null} asAgent
 * @param {string | null} [sessionId] The verified JWT session, never a request-body value.
 * @returns {Promise<Grant>}
 */
export async function authorizeItem(pool, itemId, userId, asAgent, sessionId = null) {
  if (!isUuid(itemId)) throw new Denied('not-found')
  if (asAgent !== null && !isUuid(asAgent)) throw new Denied('not-found')
  const { rows } = await pool.query(
    'SELECT * FROM files_api.open_grant($1::uuid, $2, $3, $4)',
    [itemId, userId, asAgent, sessionId])
  const row = rows[0]
  if (!row) throw new Denied('not-found')
  return {
    chatId: row.chat_id,
    epoch: row.epoch,
    contentType: row.content_type,
    kind: row.kind,
    actorId: row.actor_id,
    actorName: row.actor_name ?? '',
    sessionRequired: row.team_session_required === true,
    readOnly: row.read_only === true,
  }
}
