// Incoming webhooks: outside systems post to a group or an owner–agent DM through its secret URL.
// See handler.ts for the routes and responses, and supabase/migrations/*_group_webhooks.sql for chat.webhook_post.
//
// verify_jwt = false: the caller is an alert system or CI job with no gugu account. The token in the path is the
// credential; chat.webhook_post (service_role only) resolves it. Logs carry the route and outcome, never the path.
import { createClient } from 'npm:@supabase/supabase-js@2.110.9'
import { secretKey } from '../_shared/project-keys.ts'
import { handleWebhookRequest, rpcPost } from './handler.ts'
import { serve } from '../_shared/serve.ts'

function env(name: string): string {
  const value = Deno.env.get(name)
  if (!value) throw new Error(`${name} is not configured`)
  return value
}

const connect = () => createClient(env('SUPABASE_URL'), secretKey((name) => Deno.env.get(name)), {
  db: { schema: 'chat' }, auth: { persistSession: false, autoRefreshToken: false },
})
let service: ReturnType<typeof connect> | null = null
const client = () => (service ??= connect())

const post = rpcPost((fn, args) => client().rpc(fn, args))

const log = (event: Record<string, string | number>) => console.log(JSON.stringify(event))

serve('default', async (request) => {
  try {
    return await handleWebhookRequest(request, post, log)
  } catch (error) {
    log({ fn: 'group-webhook', outcome: 'error', reason: error instanceof Error ? error.name : 'unknown' })
    return new Response(JSON.stringify({ ok: false, error: 'unavailable' }), {
      status: 503, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    })
  }
})
