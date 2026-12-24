import { createHash, randomUUID } from 'node:crypto'

/**
 * What the attachments function does once it has read the bytes: an upload registered for `by`, its key ready for
 * file_place_as / file_replace_as. Runs with the connection's privileged role (RESET it first).
 */
export async function registeredUpload(
  db: { query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> },
  by: string, size = 1, type = 'application/octet-stream',
): Promise<{ key: string; blob: string }> {
  const key = `staging/${by}/${randomUUID()}`
  const sha = createHash('sha256').update(key).digest('hex')
  const { rows } = await db.query('SELECT blob_id FROM chat.file_blob_register($1,$2,$3,$4,$5)', [by, key, sha, size, type])
  return { key, blob: String(rows[0]!.blob_id) }
}
