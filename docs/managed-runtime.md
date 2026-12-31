# Managed runtime boundaries

This migration registers no capability, grants no client write and starts no hosts.
An operator extension must perform admission, check machine limits and bind a
dedicated endpoint. It must replace the default-deny job policy and validate
each device request. A hardware identifier only deduplicates registrations.
It cannot prove possession of a host. No interactive token may be issued to
a runtime account. The account exists to hold the existing foreign keys.

## Checks to review before activation

- Session creation, subject validation, direct profile reads and human chat
  seats exclude runtime accounts. The policy predicate can be used by the
  policy owner without granting clients access to the private schema.
- The gateway verifies a device-bound proof, derives the account, and never
  takes an account from the request. No generic command, filesystem or shell
  capability is granted. Keep prompts and host credentials out of logs.
- A claim is single-writer per host. Issuance, execution, renewal and completion
  require matching host and worker generations and an authorized active actor.
  For message jobs the current conversation policy must still agree. Hosts stop
  when the lease expires. Cancellation cannot undo external side effects.
- A deployment must also exclude non-interactive accounts from its own
  discovery, wallet, notification, and identity-linking extensions.
- Roll back in reverse migration order before enrollment. With durable work
  or accounts present, disable the extension and keep the revocation records.

See tests/integration/service/managedRuntime.test.ts for the transactional checks.
