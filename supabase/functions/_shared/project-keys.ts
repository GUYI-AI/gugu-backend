// The project's two API keys, as this function's environment gives them.
//
// Both sources stay supported. A hosted project sets SUPABASE_PUBLISHABLE_KEYS and SUPABASE_SECRET_KEYS, each a JSON
// object of keys by name with one called `default`, and its older SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY are to
// go away (https://supabase.com/docs/guides/api/api-keys). In self-hosted Supabase the new keys are optional: without
// them its compose file sets `{"default":""}`, or nothing in older versions, and the older pair is the only one there.
type Env = (name: string) => string | undefined

function projectKey(env: Env, byName: string, older: string): string {
  const keys = env(byName)?.trim()
  return (keys && (JSON.parse(keys) as Record<string, string>).default) || env(older)?.trim() || ''
}

/** The key a client carries (role anon until someone signs in); '' when the project has set none. */
export const publishableKey = (env: Env) => projectKey(env, 'SUPABASE_PUBLISHABLE_KEYS', 'SUPABASE_ANON_KEY')

/** The key that acts as service_role; '' when the project has set none. */
export const secretKey = (env: Env) => projectKey(env, 'SUPABASE_SECRET_KEYS', 'SUPABASE_SERVICE_ROLE_KEY')
