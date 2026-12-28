# One account check

Every request made with a sign-in is checked the same way, whoever the account belongs to.

| Question | Function |
|---|---|
| Can the account be used? | `identity.account_is_enabled(account)`: the Auth account exists, is not deleted, and `banned_until` is empty or past. |
| Is the sign-in behind this request still there? | `identity.account_session_is_valid(account, session_id)`: enabled, and a named session is a live one of this account. A token that names none is signed only by a service holding the signing key, and passes. |

Who asks:

- **Data API**: `identity.request_gate()`, PostgREST's pre-request. A refusal is HTTP 401 with code `PGRST303`, which
  released clients answer by renewing the token; the sign-in server then refuses a banned or signed-out account. The
  anonymous and service keys carry no subject and pass.
- **File service**: `chat.files_authorize`. A sign-in the token names has to be live. A read that names none (a
  service reading as a user, who may be an agent with no sign-in account of its own) is decided by liveness below.
  Ending a sign-in, banning or deleting an account notifies the service,
  which rechecks every open document at once; it also rechecks after its listening connection is lost and every minute.
- **Liveness**: `identity.user_is_live` is false for a banned or deleted account and for its agents.
  Both presence reads give such an agent as offline (`identity.agent_presence_reach`). A window already open is told
  when the account is disabled and when it is enabled again: the change queues the account's computers
  (`identity.account_agents_presence_changed`) and `device-presence-fanout` pushes their agents after the commit. A ban
  that lapses on its own writes nothing, so nothing is pushed until something else changes.
- **Functions that verify a token with the sign-in server and then use the service key** must ask
  `account_is_enabled` themselves: the sign-in server's `/user` answers for a banned account.

`banned_until` is the one value that says an account is disabled. An extension that disables accounts for its own
reason writes it too, and keeps it from being cleared while its reason holds.

A gate an installation already set as `pgrst.db_pre_request` is left in place; it has to include this check.
Rollback: `ops/rollback-account-session-check.sql`.
