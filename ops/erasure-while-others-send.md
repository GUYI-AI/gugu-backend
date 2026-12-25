# Releases 20261225102000 and 20261225102100: installing

Install at a quiet time. Sending a message can stall for about 10 seconds in the worst case.

The provisioning change is a release of its own so that calls arriving while the next one waits for its locks already run
it. That only holds where each release commits by itself. An installer that applies pending releases in one transaction
gets no benefit from the split: an agent being made during the install can be created without joining its project group.

After installing, search the database log for `project group enrollment failed` with `[42704]`. Each line names the agent
and the group. Nothing is lost; call the function again with the same agent id, as the agent's owner, and it joins:

```sql
BEGIN;
SELECT set_config('request.jwt.claims', json_build_object('role', 'authenticated',
    'sub', (SELECT owner_user_id FROM identity.users WHERE id = '<agent id>'))::text, true);
SELECT * FROM identity.provision_taskpage_agent('<agent id>', 'agent', 'serial', NULL, NULL, NULL,
    '<group id>', NULL, '<group name>', NULL);
COMMIT;
```

`prior_group_state` reads `active` when the agent joined an existing group. The group name is only used when the group
does not exist yet.

Rollback: `rollback-erasure-while-others-send.sql`, then `rollback-provision-without-command-key.sql`.
