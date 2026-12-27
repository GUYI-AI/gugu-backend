/**
 * @@@client-version - the client version a server supports, told to clients by public.capabilities(). It is the newest
 * stable client release at the moment the server is packaged, or set up from a checkout: nobody types it in, and every
 * upgrade brings it up to date. A package carries it in gugu-package.json.
 */
export async function releasedClientVersion() {
  const url = (process.env.GUGU_DOWNLOAD_BASE_URL || 'https://download.gugu.nextmind.space') + '/releases/latest.json'
  const refused = why => new Error(`Could not read the released client version from ${url}: ${why}. Nothing was changed.`)
  let body
  try {
    const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(30_000) })
    if (!response.ok) throw Error('HTTP ' + response.status)
    body = await response.json()
  } catch (error) {
    throw refused(error.cause?.message ?? error.message)
  }
  if (typeof body?.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(body.version)) throw refused('it names no version')
  return body.version
}

export const declareClientVersion = (db, version) => db.query(`INSERT INTO gugu_install.client_version (version) VALUES ($1)
  ON CONFLICT (singleton) DO UPDATE SET version = excluded.version`, [version])
