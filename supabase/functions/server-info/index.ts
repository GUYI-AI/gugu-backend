import { publishableKey } from '../_shared/project-keys.ts'
import { serverInfo } from './handler.ts'
import { serve } from '../_shared/serve.ts'

serve('default', (request) => serverInfo(request, publishableKey((name) => Deno.env.get(name))))
