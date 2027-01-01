// pnpm test:rates — the request rate suite of CI on a database of its own: start, install, run, stop.
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const port = process.env.GUGU_TEST_DB_PORT || '54322'
const env = { ...process.env, GUGU_TEST_DB_PORT: port,
  GUGU_INSTALL_TEST_DATABASE_URL: `postgresql://postgres:postgres@127.0.0.1:${port}/postgres?sslmode=disable` }
const node = (...args) => execFileSync(process.execPath, args, { cwd: root, env, stdio: 'inherit' })

node('scripts/test-db.mjs', 'start')
try {
  node('--test', 'tests/installation/foundation.test.mjs')
  node('scripts/test-integration.mjs', 'tests/integration/service/requestRates.test.ts')
} finally {
  node('scripts/test-db.mjs', 'stop')
}
