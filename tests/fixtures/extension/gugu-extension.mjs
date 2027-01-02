// The smallest extension setup:linux accepts, for tests/ci/linux-install.mjs. See scripts/setup-extension.mjs.
import { fileURLToPath } from 'node:url'
const here = name => fileURLToPath(new URL(name, import.meta.url))

export const extension = {
  name: 'the sample extension',
  capabilities: ['sample_extension'],
  closedSignUp: true,
  schemas: ['sample_api'],
  functions: { directory: here('functions'), names: ['sample-extension'] },
  pages: { directory: here('pages'), routes: { '/sample/page': 'page.html' } },
  services: [{ name: 'gugu-sample', directory: here('service'), entry: 'server.mjs', port: 8798, portSetting: 'GUGU_SAMPLE_PORT',
    environment: { SAMPLE_KEY: '${GUGU_SAMPLE_KEY}', SAMPLE_SERVICE_BREAK: '${SAMPLE_SERVICE_BREAK:-}' } },
  { name: 'gugu-web', directory: here('web'), port: 8797, takesApiPort: settings => Boolean(settings.SAMPLE_TAKES_API_PORT),
    publish: settings => ['127.0.0.1:8797:8797', ...settings.SAMPLE_TAKES_API_PORT ? [`127.0.0.1:${settings.API_GW_HTTP_PORT}:8000`] : []],
    volumes: () => ['gugu-sample-shared:/shared'], environment: {} }],
  secrets: ['GUGU_SAMPLE_KEY'],
  environment: () => ({ SAMPLE_GREETING: '${SAMPLE_GREETING}' }),
  authEnvironment: () => ({ GOTRUE_SAMPLE_GREETING: '${SAMPLE_GREETING}', GOTRUE_RATE_LIMIT_EMAIL_SENT: '321' }),
  check({ settings }) {
    if (!settings.SAMPLE_GREETING) throw Error('Set SAMPLE_GREETING in the stack .env')
  },
  installed: async query => (await query("SELECT to_regclass('sample_api.runs') IS NOT NULL AS yes"))[0].yes,
  async verify(db, community) {
    const query = async sql => (await db.query(sql)).rows
    // An installation that failed half-way has no run yet, and setup must be able to go on from there.
    if ((await query('SELECT n FROM sample_api.runs WHERE n < 1')).length) throw Error('The sample extension started from another baseline')
    await community.verifyInstalled(query)
  },
  async install(db, community, { settings }) {
    if (await this.installed(async sql => (await db.query(sql)).rows)) {
      const query = async (sql, _readOnly, parameters) => {
        const result = await db.query(sql, parameters)
        return (Array.isArray(result) ? result.at(-1) : result).rows
      }
      await community.installReleases(query)
    } else {
      await db.query(`CREATE SCHEMA billing; CREATE SCHEMA sample_api; CREATE TABLE sample_api.runs(n integer);
        GRANT USAGE ON SCHEMA sample_api TO anon; GRANT SELECT ON sample_api.runs TO anon`)
    }
    if (settings.SAMPLE_BREAK) throw Error('The sample extension was told to fail')
    // A run counts once its services came up too.
    if (!settings.SAMPLE_SERVICE_BREAK) await db.query('INSERT INTO sample_api.runs SELECT count(*) + 1 FROM sample_api.runs')
  },
}
