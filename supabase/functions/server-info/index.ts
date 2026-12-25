import { publishableKey } from '../_shared/project-keys.ts'
import { serverInfo } from './handler.ts'

Deno.serve((request) => serverInfo(request, publishableKey((name) => Deno.env.get(name))))
