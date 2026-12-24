# Self-managed gateway policies

Partial policies for the Kong gateway of a self-managed Supabase CLI stack.
None is a complete Kong declarative configuration, and none changes a running
gateway by itself. They are not applied by `pnpm run setup`; Supabase
Cloud gateway configuration is managed by Supabase.

## CORS: `storage-cors.json`

The source of the managed fields for the existing CORS plugins on the named
services.

- `rest-v1`: cache successful browser preflights for 7200 seconds (Chromium's cap). Each actual REST
  request still passes through authentication and database authorization.
- `auth-v1`: the same 7200 seconds. A client refreshes its session token with a cross-origin POST to
  `/auth/v1/token`; without this every refresh after 5 seconds pays a preflight first (about half a second measured on
  waking).
- `functions-v1`: the same 7200 seconds. The gateway answers an Edge Function's preflight itself, so the
  `Access-Control-Max-Age` a function returns never reaches the browser; without this the browser keeps the
  preflight for its 5-second default.
- `storage-v1` and `storage-v1-s3`: expose `Content-Range`, `Accept-Ranges` and
  `Content-Length` so browser downloads can inspect range responses.

Deployment tooling merges these fields into each service's existing CORS plugin. It
preserves unrelated exposed headers, origins, allowed methods, credentials and
routes. The CLI's boot file carries no authentication plugins or consumers, and must
not gain any (see below).

## Admin routes: `admin-routes.json`

`service_role_only` lists the gateway services that only the service-role key may
use. The CLI routes these administrative upstreams with CORS only, and
postgres-meta and the Studio MCP endpoint do no authentication of their own:

| Service | Path | Upstream |
| --- | --- | --- |
| `pg-meta` | `/pg/` | postgres-meta |
| `mcp` | `/mcp` | Studio MCP endpoint |
| `rest-admin-v1` | `/rest-admin/v1/` | PostgREST admin server |
| `analytics-v1` | `/analytics/v1/` | Logflare |
| `pooler-v2-ws` | `/pooler/v2/` | Supavisor |

Each listed service gets `key-auth` with `hide_credentials: true` and `acl` allowing
only group `admin`. One `service_role` consumer in that group holds the stack's
existing service-role JWT and secret key. Self-hosted Supabase uses the same
pattern. Deployment tooling reads both keys from the running gateway at deploy time,
never from source. A GET or POST to these paths without a key, or with the anon or
publishable key, must answer 401 or 403 at the gateway, never 2xx. A CORS preflight
(`OPTIONS` with `Origin` and `Access-Control-Request-Method`) is the exception: the
`cors` plugin runs before `key-auth` and answers it without reaching the upstream.
Tenant routes are unchanged.

Studio and Vector reach postgres-meta and Logflare directly on the Docker network.
The CLI's PostgREST readiness probe sends the secret key, so it keeps working.
`{"service_role_only": []}` restores the CLI routing.

The CLI's Kong loads only `request-transformer` and `cors`. Tooling must not add
`key-auth` or `acl` to the file the container boots from: Kong would refuse it on
the next restart. Activate the secured configuration with a reload that enables the
two plugins; a restart then falls back to the boot file.

## Access log: `access-log-redaction.json`

`redact_token_prefixes` lists token prefixes whose secret part must not reach the
gateway's access log. A group webhook carries its token in the URL
(`/functions/v1/group-webhook/ggwh_…`). The CLI's Kong writes every request line
to its access log, and Vector forwards that log to Logflare. Deployment tooling
ends the logged request line at the first token: everything before it stays, then
`ggwh_[redacted]` and the protocol, so any later token, path or query is dropped.
The line keeps nginx's `combined` layout. Without this file, or with `[]`, the
gateway keeps its default access log, as older backend revisions do.

The error log is not covered: nginx writes the full request line there when an
upstream fails, and its format cannot be changed.

## Applying the policies

Read the policies from the selected backend revision. Validate the resulting Kong
configuration before reload, and reload gracefully. Restore the original
configuration if validation or response checks fail. Recreating the CLI stack
regenerates the gateway file, so apply the policies again afterwards.
