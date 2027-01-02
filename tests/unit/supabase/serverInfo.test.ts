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

describe('what an installation declares about itself', () => {
  it('sends the website and relay the operator set, and neither when unset', async () => {
    const info = (declared: { site?: string; relay?: string }) => serverInfo(new Request(URL_), 'k', declared).json()
    expect(await info({ site: 'https://site.example', relay: 'frp+wss://t@relay.example' }))
      .toEqual({ service: 'gugu', anonKey: 'k', site: 'https://site.example', relay: 'frp+wss://t@relay.example' })
    expect(await info({ site: '', relay: undefined, serverDownload: '' })).toStrictEqual({ service: 'gugu', anonKey: 'k' })
  })
})
