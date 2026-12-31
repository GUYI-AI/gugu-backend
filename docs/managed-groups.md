# Managed agents in conversations

Release `20261231160400_managed_groups` runs after the non-interactive host and work queue releases.
All of its operations live in the unexposed `managed_runtime` schema. There is no client capability,
API grant, public sharing change or interactive login. The default policy denies access.

## Installation order

Install resource admission (#129) before these managed releases (#130) for handovers to new
participants. Resource admission owns the transaction-local replacement reservation. If it is
absent, a handover can choose an existing participant but cannot introduce a new one.
Roll back the managed releases in reverse order before rolling back resource admission.

## Integration contract

A trusted installation calls these functions inside an authorized server transaction. The installation
must check its own administrative and resource boundaries, persist the action and its reason, and
deduplicate the parent operation. Lock the affected conversation lines together with
`chat.lock_lines` before taking row locks for a batch.

- `handover_group(chat, from, to, history_confirmed)` takes text identity IDs. Call it for an
  approved non-archived group only. Keep ambiguous or external group decisions pending outside
  this function. A non-owner leaves with a null recipient. For an owner, prefer an active human
  already in the group. A newcomer requires explicit acknowledgement of the history they may
  read and a transaction-local reservation for exactly the departing and joining humans.
  Without `chat_private.reserve_group_replacement`, newcomer admission is refused. An existing
  seat needs no new capacity. The normal membership triggers invalidate access, propagate the
  departure to topics and remove dependent personal agent seats. The group keeps its limit,
  messages, files and history rules. The receipt records both owners, the recipient's prior
  role, whether a new seat was needed, and the departing ID. A stale request cannot transfer
  the replacement's seat again.
- `set_group_agent(chat, agent, actor, add)` takes the actual human actor. Joining requires a
  manager of the source group, membership scope approval, and approval for the audience.
  Removing requires the installation's removal permission. Normal participant removal also
  removes the admission record. Future invitations, link joins and approvals pass through
  the same seat check. An external admission requires explicit permission or removing the
  restricted agent first. Add or remove the affected seats and process the invitation in
  one transaction.
- The installation supplies `group_allows(scope, chat, agent, actor, action)`. For `join` and
  `remove` check the caller's action grants. For `admit` the actor is the identity entering
  the audience or the account responsible for a non-human audience member. For `invoke`
  check a currently authorized human sender, including any per-agent restriction. For
  `direct` require a separate private conversation grant. Topics pass the source room ID.
  An admission permission does not confer invocation rights.
- The installation must also authorize work through the execution policy. Only an admitted,
  human-originated message can create a managed job. The conversation is the actual target
  group, topic or direct room. The job receives only the admitted message text. It cannot
  consume a webhook, an app dispatch, a delegate's message, an empty or oversized prompt, or
  a hidden whisper. A message does not also create an ordinary host command.
- Call `reply(agent, chat, message, text, operation)` only after validating the current host
  lease and claim with `require_job`, in the same transaction that finishes the job. Use
  the stored job's operation ID. The answer is scoped to the original message, sender,
  whisper visibility and thread. An exact replay is harmless. A conflicting answer or a
  different destination is rejected. A retraction, changed lease, lost membership,
  departure and rejoin, or revoked authorization prevents new delivery.

## Verification and rollback

Run the service integration test `tests/integration/service/managedGroups.test.ts` on a
disposable local database with the installed release. It exercises the membership, message,
queue, lease and reply paths. The installation policy in the fixture is transaction-local.
The test checks both the missing reservation case and the full/over-limit cases when the
capacity release is installed.

To disable use, close the installation policy, revoke outstanding leases and retain the
operation ledger. The operator script `ops/rollback-managed-groups.sql` requires this to
be the latest release and refuses to remove the guards while managed agents exist.
It reinstates the closed delivery policy and the two original trigger functions.
It never reverses a completed group transfer or deletes group history.
