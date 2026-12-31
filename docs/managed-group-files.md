# Group files and device-only revisions

Release `20261231160500_managed_group_files` requires the managed runtime schema.
The operator supplies a private `managed_runtime.requires_storage(p_chat text)` policy
for explicitly identified source groups. The default is false. Missing or null policy
data must not be interpreted as permission to store a file only on a device.

## Sending

The signed-in user calls `chat.file_storage_required(p_chat text,p_as text default null)`
with the actual destination group or topic. The caller must be allowed to act as the
named identity and access the source workspace. Leave the second argument out to
act as the signed-in user. A true result requires the composer to disclose group
storage and choose the normal upload path. Upload, placement, quota admission,
existing object retention and folder access all keep their original rules.

A stale result or a legacy device publisher can still reach the write boundary.
New local-only folder items, replacing stored bytes with a device reference, and
new messages reusing a historical local reference fail with
`managed_storage_required`. The sender must upload the actual bytes before
retrying. A failed upload must never fall back to a device-only publication.
The migration does not copy, extend the lifetime of, or remove existing files.

## Voluntary handoff before account disablement

The current holder can page through `chat.my_device_group_files(p_after uuid,p_limit integer)`.
Use the last returned item ID as the exclusive cursor. Page size is 1–100.
Rows give item, group, device, filename, length, digest and update timestamp. No
filesystem path or read capability is included. The server can use
`managed_runtime.pending_group_files(owner)` to count pending files before
removing memberships. The installation must restrict counts to its own source groups.

The client asks the holder to select files. Resolve an item with the existing file
resolver, check the revision and the local path boundary, upload the selected bytes,
then use `file-upload-settle` with the item ID and staging key. Readers cannot
trigger the historical file's automatic upload by requesting it. Settlement requires
the signed-in account to remain live and the current holder to remain in the group.
Existing byte and chat checks apply. On failure leave the item pending. No substitute
account, read-back capability, post-disable upload path or local delete permission
is created by this release.

`ops/rollback-managed-group-files.sql` requires a disabled installation policy and
the latest release. It removes the new rules and RPCs while preserving stored bytes.
The integration scenarios are in `tests/integration/service/managedGroupFiles.test.ts`.
