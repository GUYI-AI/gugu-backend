// The `face` function: an agent's face at a public address (_shared/agent-face-core.ts says what it answers and why).
import { logDbCode } from '../_shared/log-db-code.ts'
import { createClient } from 'npm:@supabase/supabase-js@2.110.9'
// @deno-types="./resvg/index.d.ts"
import { initWasm, Resvg } from './resvg/index.mjs'
import { RESVG_WASM_BASE64 } from './resvg/wasm.ts'
import { handleFace } from '../_shared/agent-face-core.ts'
import { secretKey } from '../_shared/project-keys.ts'

/** The PNG's edge in pixels: a stamp shows it at about 20 px, so this stays sharp at 3x. */
const FACE_PX = 64
const identityLogFields = Symbol('identityLogFields')

function env(name: string): string {
  const value = Deno.env.get(name)
  if (!value) throw new Error(`${name} is not set`)
  return value
}

const identity = createClient(env('SUPABASE_URL'), secretKey((name) => Deno.env.get(name)), {
  auth: { persistSession: false, autoRefreshToken: false },
  db: { schema: 'identity' },
})

// resvg's wasm is in the function's own code (resvg/wasm.ts): the edge runtime does not fetch it, and no deploy path drops it.
let wasm: Promise<void> | null = null
const resvgReady = () => wasm ??= initWasm(Uint8Array.from(atob(RESVG_WASM_BASE64), (c) => c.charCodeAt(0)))
  .catch((error: unknown) => { wasm = null; throw error })

Deno.serve(async (request) => {
  try {
    return await handleFace(request, {
      async readIdentity(id) {
        const { data, error } = await identity.from('users').select('type, avatar').eq('id', id).maybeSingle()
        if (error) throw Object.assign(new Error('identity read failed'), { [identityLogFields]: logDbCode(error) })
        return data
      },
      async render(svg) {
        await resvgReady()
        return new Resvg(svg, { fitTo: { mode: 'width', value: FACE_PX } }).render().asPng()
      },
    })
  } catch (error) {
    console.error('[face] render failed', error instanceof Error && identityLogFields in error ? error[identityLogFields] : {})
    return new Response(null, { status: 500, headers: { 'Cache-Control': 'no-store' } })
  }
})
