import { serverInfo } from './handler.ts'

Deno.serve((request) => serverInfo(request, Deno.env.get('SUPABASE_ANON_KEY')))
