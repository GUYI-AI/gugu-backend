# Project files: kept on a device, uploaded on demand

Database and source tests do not prove desktop or Android behavior; client resolution and its product acceptance are separate work.

## Where a device-kept file is

A project chat has no host and no file policy. A file sent from a member's device can stay on that device (its sender's own setting, `chat.file_storage_of`); its folder entry (`chat.workspace_items`) then names where that device keeps it: `host_device_id`, `host_project_id` (the project on that device, or `device-store` when the device keeps it in its own store), `host_root` (the absolute root of that project on the device) and `relative_path`. The file is at `host_root/relative_path`. `host_root` is NULL for a file in the device store and where the root is not known (a project bound to no chat when the root was backfilled, or a publication from a client released before roots were reported that keeps no earlier root). Members do not read these columns directly; they are read through the file functions.

A device-kept file can be read while its device exists. Whether a reader reaches that device is decided when it reads, not by any project binding: `identity.device_projects` is not consulted by availability, resolution or publication. A file whose device was removed resolves as gone.

## Publication

`file_device_publish` records a device, project, the project's root on the device (`p_root`; none for `device-store`), canonical relative path, SHA-256, size, name and content type. Negative sizes, traversal, absolute paths, Windows drive/UNC paths, control characters and ambiguous separators are refused atomically. Existing documents and files belonging to another group cannot be overwritten. A writer names the moment it read the file (`updated_at`); a change since is refused. Only the caller's own device can be named; any member's device may publish a file's new bytes, which that device then keeps. The holding device must still perform its realpath/root fence and verify SHA before serving bytes: metadata alone is not filesystem authorization.

Composer preparation does not publish files. Ordered commit passes the message to the same `file_device_publish` entry point, which records the file and sends its message in one transaction. A failed message, recipient, payload or idempotency check rolls back the file row too. The entry point is `SECURITY INVOKER`, so `send_message_idempotent` runs with the caller's original message RLS. Calling it from a definer would bypass that RLS; the negative recipient contract protects this boundary. Thread fields retain the existing sender behavior.

The private schema `file_private` holds the definer publication kernel (`publish_revision`). Exclude this schema from every PostgREST exposed-schema configuration. PUBLIC and anon have no access; authenticated needs schema usage and execute on this one kernel because an invoker cannot call a function without its caller's permission. That kernel checks the caller's own device and group membership, performs no message send, and gives no permission beyond the public publication API.

For a file sent in a topic, the resource and quota still belong to the source group.

## Reading

`file_resolve_as` is the common metadata entry point for device-kept files, managed objects, message attachments and private task attachments. It delegates actor, membership, message visibility and managed-object permissions to the existing helpers and returns no signing URL, arbitrary-path read or device write capability. For a device-kept file it answers `source: local` with the device, its label and whether it is online, the project and `relative_path`, and to the holder's own account (whose devices reach it over SSH) the project's absolute root `host_root`. The HTTP metadata endpoint accepts `ref` or a bounded `refs` batch of 1–200 exact references; both normalize to the same ACL calls.

A reader reads a device-kept file, in order: on the same device; over the reader's own SSH link to the holding device; otherwise it asks the holder to upload it.

- `chat.file_upload_request(p_ref, p_as)` resolves the reference as the reader. Anything that is not a device-kept file is answered as resolved (a stored file is read as it is; what the reader cannot see is gone). An online holder is told on its device channel (`gugu:<device>:rpc`, event `files.upload`, payload: item, chat, sha256, size and where the device keeps it), at most once per reader and file every 30 seconds (`chat.file_upload_requests`), and the answer is `{status: 'requested'}`. An offline holder: `{status: 'offline', host_label}`, so the reader says whose device the file is on. A file larger than the upload limit is refused (`too_large`) rather than asked for.
- The holder uploads the bytes as any upload (`upload`, and the parts routes for large files; a direct upload of bytes it already stores needs none), then calls the attachments route `file-upload-settle {item_id, staging_key}`. The route registers the upload as any upload is registered, then `chat.file_device_upload_settle` lets the file take the bytes: only the account of the device that keeps the file, with an upload made for the file's chat, whose sha256 and size are the ones the device published (`upload_mismatch` otherwise). The file is then a stored file: the same content, so its `updated_at` and `read_only` do not change, and nothing about it expires because it was asked for. Settling again (a retry, or a second upload of the same bytes) answers the file as it is.
- The reader sees the file change (`workspace_changed`) or resolves it again, and reads the object.

A download (`file_transfer_download_as`) of a device-kept file signs nothing: it answers `pending`, like a declared file whose bytes have not arrived.

Folder entries of device-kept files follow the ordinary folder rules for rename, move and delete, like cloud files. A device-kept file changes where it is only by a publication from a device, or by becoming a stored file with its bytes. A metadata deletion does not delete a path on the holding device.

All tables have RLS and no direct API grants. Only intended metadata, publication and upload-request functions are granted to authenticated; internal trigger and envelope functions remain closed.

## Retired temporary transfers

Encrypted temporary relay copies (`chat.file_temporary_transfers`, their keys, read-once and 1d/7d/30d keeping, the account settings `temporary_transfer` and `retention`) are gone. Relay copies still in the logical bucket `temporary` were handed to the blob collector by that migration. Until they are collected, `temporary` stays an allowed `chat.file_blobs.bucket_id`, the attachments collector removes its objects from the same object store as `oss`, and `chat.file_transfer_downloads_closed` still closes its download leases (`@@@drain`). The migration that drops those checks first that no blob is left in the bucket.

The account setting `temporary_retention` is unrelated: it is how long a file marked temporary keeps its cloud copy (`chat.file_temporary_interval`).

## One backend activation event

The budget enforcement code is already part of the integration branch. Deploying any later function bundle activates that same enforcement. Do not schedule an intermediate deployment while a previous compatible function bundle remains active. The rollout and budget reactivation are one switchover, gated by the same operator checklist:

1. Inventory the versions of actually running desktop, mobile and per-account server processes, with fresh observations. A downloaded package or desired-version record is not evidence. Exercise upload, commit and verified download for every active ingress. All known active uploaders must send the complete bounded protocol; unknown and incompatible active processes block activation. Document the explicitly accepted cutoff for offline legacy clients.
2. Review and write the complete global `chat.file_transfer_limits` settings while intake is held: storage/download global, account and group limits, file ceiling, permit lifetime, signing lifetime/counts, optional link throttle, expiry threshold/idle interval and warning threshold. Keep `paused` true until the cutover. Verify the real provider ceiling, required read permissions and both cached and uncached 60-second authentication. Optional rate rules are a separate provider configuration change. A rollback function bundle may not honor `paused`; an operational intake hold is required during drain.
3. Reconcile authoritative physical inventory, exact object ownership, held upload permits and trusted completed download logs. Conservatively deduct unassignable prior usage from the available monthly budget. Missing observations, an expired link or one HEAD 404 do not release reservations. Keep original ledgers and a configuration snapshot.
4. Drain previously issued capabilities and accepted uploads using trusted terminal evidence, finish the inventory delta, then deploy the reviewed combined source once through the existing deployment lock. Verify migrations and functions together; do not reapply or rewrite released migration history.
5. Unpause and run real small-file upload/commit/download/SHA canaries plus exhausted-budget, full-storage and account-isolation refusals before removing the intake hold. On any failed gate, retain the hold or restore the single prior compatible function bundle and configuration snapshot. No compatibility dispatch or server restart is introduced.

Fresh installation and an upgrade from the real integration base must install identical guarded sharing functions. Original negative ACL and metadata-only timestamp assertions remain unchanged.
