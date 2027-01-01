// The `face` function: an agent's face at a public address (_shared/agent-face-core.ts says what it answers and why).
import { logDbCode } from '../_shared/log-db-code.ts'
import { createClient } from 'npm:@supabase/supabase-js@2.110.9'
import { handleFace } from '../_shared/agent-face-core.ts'
import { secretKey } from '../_shared/project-keys.ts'
import { serve } from '../_shared/serve.ts'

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

serve('default', async (request) => {
  try {
    return await handleFace(request, {
      async readIdentity(id) {
        const { data, error } = await identity.from('users').select('type, avatar').eq('id', id).maybeSingle()
        if (error) throw Object.assign(new Error('identity read failed'), { [identityLogFields]: logDbCode(error) })
        return data
      },
    })
  } catch (error) {
    console.error('[face] request failed', error instanceof Error && identityLogFields in error ? error[identityLogFields] : {})
    return new Response(null, { status: 500, headers: { 'Cache-Control': 'no-store' } })
  }
})
