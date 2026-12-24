// For generated ASCII passwords only. PostgreSQL accepts the SCRAM verifier directly in CREATE ROLE,
// so even a deployment that records DDL never receives the password in a statement (RFC 5802 §3).
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto'

export async function newFilesPassword(db) {
  // Use the server's SCRAM cost. Versions predating the setting always use 4096.
  const { rows } = await db.query("SELECT current_setting('scram_iterations', true)::integer AS iterations")
  const iterations = rows[0].iterations ?? 4096
  const password = randomBytes(32).toString('hex')
  const salt = randomBytes(16)
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256')
  const key = label => createHmac('sha256', salted).update(label).digest()
  const stored = createHash('sha256').update(key('Client Key')).digest('base64')
  const server = key('Server Key').toString('base64')
  const verifier = `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${stored}:${server}`
  return { password, verifier }
}
