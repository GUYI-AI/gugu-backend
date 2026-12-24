import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { mimeTypeFromName } from '../../../supabase/functions/_shared/client-shared/imageMime.mjs'
import { workspaceUploadKind } from '../../../supabase/functions/_shared/client-shared/workspaceUpload.mjs'

// A document's content type comes from its name in the database (chat.workspace_document_type). The client decides an
// upload is a document by the same table (imageMime.mjs, pinned here byte for byte), so the two must name the same
// suffixes with the same types: a suffix the client calls text and the database does not would refuse that upload.
const dir = new URL('../../../supabase/migrations/', import.meta.url)
const defining = readdirSync(dir)
  .filter((name) => name.endsWith('.sql'))
  .sort()
  .map((name) => readFileSync(new URL(name, dir), 'utf8'))
  .filter((sql) => sql.includes('FUNCTION chat.workspace_document_type(p_name text)'))
const latest = defining.at(-1) ?? ''
const body = latest.slice(latest.indexOf('FUNCTION chat.workspace_document_type(p_name text)'))
const databaseTable = Object.fromEntries(
  [...body.slice(0, body.indexOf('END')).matchAll(/WHEN '([a-z0-9+]+)' THEN '([^']+)'/g)].map((m) => [m[1], m[2]]),
)

const mimeSource = readFileSync(new URL('../../../supabase/functions/_shared/client-shared/imageMime.mjs', import.meta.url), 'utf8')
const clientSuffixes = [...mimeSource.slice(mimeSource.indexOf('const MIME_BY_EXT')).matchAll(/^\s+([a-z0-9]+): '/gm)].map((m) => m[1])
const isText = (type: string | null) => type === 'application/json' || !!type?.startsWith('text/')
const clientTextTable = Object.fromEntries(
  clientSuffixes.map((ext) => [ext, mimeTypeFromName(`a.${ext}`)] as const).filter(([, type]) => isText(type)),
)

describe('a document\'s type from its name', () => {
  it('names the same text suffixes and types as the client\'s table', () => {
    expect(Object.keys(clientTextTable).length).toBeGreaterThan(20)
    expect(databaseTable).toEqual(clientTextTable)
  })

  it('agrees with the client\'s upload classifier on every text suffix', () => {
    const bytes = new TextEncoder().encode('{}')
    for (const [ext, type] of Object.entries(databaseTable)) {
      expect(workspaceUploadKind(`a.${ext}`, bytes), ext).toMatchObject({ kind: 'document', contentType: type })
    }
  })

  // A name the table does not know stays a stored file, whatever type its sender declared (a browser's text/rtf).
  it('takes the name as the only type: an ASCII .rtf is a stored file', () => {
    expect(workspaceUploadKind('report.rtf', new TextEncoder().encode('{\\rtf1 plain}'))).toMatchObject({ kind: 'file' })
  })
})
