// The project's two API keys, as this function's environment gives them.
//
// Both sources stay supported. In a hosted project the new keys come first (SUPABASE_PUBLISHABLE_KEYS and
// SUPABASE_SECRET_KEYS, each a JSON object of keys by name with one called `default`): once the older pair is
// deactivated, its variables keep their dead values, so they cannot be tried first
// (https://github.com/supabase/supabase/issues/37648). Everywhere else SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY
// are the installation's keys: new ones are optional in self-hosted Supabase, and their variables may be empty or hold
// a tool's built-in value, the same on every machine. They are not read there.
type Env = (name: string) => string | undefined

function projectKey(env: Env, byName: string, older: string): string {
  // Set by the hosted platform only (https://supabase.com/docs/guides/functions/secrets#default-secrets).
  if (env('DENO_DEPLOYMENT_ID')) {
    const keys = env(byName)?.trim()
    const key = keys && (JSON.parse(keys) as Record<string, string>).default
    if (key) return key
  }
  return env(older)?.trim() ?? ''
}

/** The key a client carries (role anon until someone signs in); '' when the project has set none. */
export const publishableKey = (env: Env) => projectKey(env, 'SUPABASE_PUBLISHABLE_KEYS', 'SUPABASE_ANON_KEY')

/** The key that acts as service_role; '' when the project has set none. */
export const secretKey = (env: Env) => projectKey(env, 'SUPABASE_SECRET_KEYS', 'SUPABASE_SERVICE_ROLE_KEY')
