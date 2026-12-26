// What a client needs to use this installation when all it has is the address the person typed.
// The key is public by design (every client ships it), so no sign-in is required. `anonKey` is the field's name in
// released clients; the value is the project's publishable key where it has one (_shared/project-keys.ts).
const HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
}

export function serverInfo(request: Request, anonKey: string | undefined): Response {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: HEADERS })
  if (request.method !== 'GET') return new Response(JSON.stringify({ error: 'method_not_allowed' }), { status: 405, headers: HEADERS })
  if (!anonKey) return new Response(JSON.stringify({ error: 'anon_key_missing' }), { status: 500, headers: HEADERS })
  return new Response(JSON.stringify({ service: 'gugu', anonKey }), { headers: HEADERS })
}
