import { publishableKey } from '../_shared/project-keys.ts'
import { serverInfo } from './handler.ts'
import { serve } from '../_shared/serve.ts'

serve('default', (request) => serverInfo(request, publishableKey((name) => Deno.env.get(name)),
  { site: Deno.env.get('GUGU_SITE_ORIGIN'), relay: Deno.env.get('GUGU_PUBLIC_RELAY_URL'), serverDownload: Deno.env.get('GUGU_SERVER_DOWNLOAD_BASE') }))
