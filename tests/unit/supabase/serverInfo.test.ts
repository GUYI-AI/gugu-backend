import { describe, expect, it } from 'vitest'
import { serverInfo } from '../../../supabase/functions/server-info/handler'

const URL_ = 'https://project.example/functions/v1/server-info'

describe('server-info', () => {
  it('tells a client with only the address the public key', async () => {
    const response = serverInfo(new Request(URL_), 'public-anon-key')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ service: 'gugu', anonKey: 'public-anon-key' })
  })

  it('refuses writes and reports a missing key instead of answering without one', () => {
    expect(serverInfo(new Request(URL_, { method: 'POST' }), 'public-anon-key').status).toBe(405)
    expect(serverInfo(new Request(URL_), undefined).status).toBe(500)
  })
})
