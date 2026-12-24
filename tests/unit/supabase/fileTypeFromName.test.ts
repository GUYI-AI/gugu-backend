import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { resolveAttachmentMimeType } from '../../../supabase/functions/_shared/client-shared/imageMime.mjs'

// A file item declared generic takes the type its name says in the database (chat.file_type_from_name), by the client's
// own table (`resolveAttachmentMimeType`, imageMime.mjs pinned here byte for byte). The two must name the same suffixes
// with the same types, or a file would be typed one way when the client sends it and another when an old client or an
// App publishes it.
const dir = new URL('../../../supabase/migrations/', import.meta.url)
const signature = 'FUNCTION chat.file_type_from_name(p_name text)'
const latest = readdirSync(dir).filter((name) => name.endsWith('.sql')).sort()
  .map((name) => readFileSync(new URL(name, dir), 'utf8')).filter((sql) => sql.includes(signature)).at(-1) ?? ''
const body = latest.slice(latest.indexOf(signature))
const databaseTable = Object.fromEntries(
  [...(/ AS (\$\w*\$)([\s\S]*?)\1;/.exec(body)?.[2] ?? '').matchAll(/\('([a-z0-9]+)','([^']+)'\)/g)].map((m) => [m[1], m[2]]),
)

const mimeSource = readFileSync(new URL('../../../supabase/functions/_shared/client-shared/imageMime.mjs', import.meta.url), 'utf8')
const table = mimeSource.slice(mimeSource.indexOf('const MIME_BY_EXT'), mimeSource.indexOf('\n}\n', mimeSource.indexOf('const MIME_BY_EXT')))
const clientSuffixes = [...table.matchAll(/^\s+([a-z0-9]+): '/gm), [, 'guguext']].map((m) => m[1])
const clientTable = Object.fromEntries(clientSuffixes.map((ext) => [ext, resolveAttachmentMimeType(`a.${ext}`, 'application/octet-stream')]))

describe('a file\'s type from its name', () => {
  it('names the same suffixes and types as the client\'s resolveAttachmentMimeType', () => {
    expect(Object.keys(clientTable).length).toBeGreaterThan(60)
    expect(clientTable.mp4).toBe('video/mp4')
    expect(databaseTable).toEqual(clientTable)
  })
})
