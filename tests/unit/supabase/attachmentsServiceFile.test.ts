// The service placing a new file for an account (attachments `upload` / `place` with the service-role key): the same
// handlers as a signed-in caller, every database check made as the named account through chat.attachments_call_for.
import { describe, expect, it } from 'vitest'
import { type AttachmentsDeps, handleServiceFile, Refusal } from '../../../supabase/functions/_shared/attachments-core'

const ACCOUNT = '11111111-1111-4111-8111-111111111111'
const SHA = 'ab'.repeat(32)

/** Deps whose database refuses at the first check, recording every call the handler made. */
function world() {
  const calls: { fn: string; args: Record<string, unknown> }[] = []
  const refuse = async (fn: string, args: Record<string, unknown>) => {
    calls.push({ fn, args })
    return { data: null, error: { message: 'Upload actor is not authorized', hint: 'file_transfer_denied' } }
  }
  const deps = {
    serviceRpc: refuse,
    userRpc: async () => { throw new Error('the signed-in caller path must not be used') },
  } as unknown as AttachmentsDeps
  return { deps, calls }
}
const refusal = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => null, (e) => e)
  expect(error).toBeInstanceOf(Refusal)
  return { status: (error as Refusal).status, code: (error as Refusal).code, message: (error as Refusal).message }
}

describe('handleServiceFile', () => {
  it('upload: the permit is asked for as the named account, through attachments_call_for', async () => {
    const { deps, calls } = world()
    expect(await refusal(handleServiceFile(deps, 'upload', {
      account: ACCOUNT, as: ACCOUNT, chat_id: 'c1', request_id: '22222222-2222-4222-8222-222222222222',
      sha256: SHA, size_bytes: 10, content_type: 'video/mp4',
    }))).toMatchObject({ status: 403, code: 'denied' })
    expect(calls).toEqual([{ fn: 'attachments_call_for', args: {
      p_account: ACCOUNT, p_fn: 'file_managed_upload_prepare',
      p_args: { p_chat: 'c1', p_as: ACCOUNT, p_bytes: 10, p_content_type: 'video/mp4' },
    } }])
  })

  it('place: the scope check is made as the named account for the named identity', async () => {
    const { deps, calls } = world()
    const key = `direct/${ACCOUNT}/22222222-2222-4222-8222-222222222222`
    expect(await refusal(handleServiceFile(deps, 'place', {
      account: ACCOUNT, as_user_id: ACCOUNT, chat_id: 'c1', staging_key: key, file_name: 'v.mp4', content_type: 'video/mp4',
    }))).toMatchObject({ status: 403, code: 'denied' })
    expect(calls).toEqual([{ fn: 'attachments_call_for', args: {
      p_account: ACCOUNT, p_fn: 'file_managed_upload_scope', p_args: { p_key: key, p_as: ACCOUNT, p_chat: 'c1', p_item: null },
    } }])
  })

  it('nothing is inferred: no account, no identity, or (upload) no SHA-256 is refused before the database', async () => {
    const { deps, calls } = world()
    const upload = { account: ACCOUNT, as: ACCOUNT, chat_id: 'c1', request_id: 'r', sha256: SHA, size_bytes: 10 }
    const place = { account: ACCOUNT, as_user_id: ACCOUNT, chat_id: 'c1', staging_key: 'k', file_name: 'v.mp4' }
    for (const [route, body, missing] of [
      ['upload', upload, 'account'], ['upload', upload, 'as'], ['upload', upload, 'sha256'],
      ['place', place, 'account'], ['place', place, 'as_user_id'],
    ] as const) {
      const { [missing]: _, ...rest } = body as Record<string, unknown>
      expect(await refusal(handleServiceFile(deps, route, rest))).toEqual({ status: 400, code: 'invalid', message: `${missing} is required` })
    }
    expect(calls).toEqual([])
  })

  it('only a new file: replacement, parts and a keep class are refused before the database', async () => {
    const { deps, calls } = world()
    for (const extra of [{ item_id: 'i1' }, { parts: true }, { keep: 'permanent' }]) {
      expect(await refusal(handleServiceFile(deps, 'place', {
        account: ACCOUNT, as_user_id: ACCOUNT, chat_id: 'c1', staging_key: 'k', file_name: 'v.mp4', ...extra,
      }))).toMatchObject({ status: 400, code: 'invalid' })
    }
    expect(calls).toEqual([])
  })
})
