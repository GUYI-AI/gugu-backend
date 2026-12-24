# Personal sticker metadata API v1

## Identity and compatibility

All RPCs are in `identity` and derive the owner from `personal_sticker_owner()`, the existing authenticated active human-session gate. No owner ID is supplied by the caller. Anonymous, service-role and direct table access remain denied. Agent tool callers additionally enforce `checkStickerActor`, explicit owner request and source-message visibility; the database does not grant agents independent authority.

Existing batch import (1–6 items), receipt reconciliation (1–60 IDs), page views, update, remove, picker, and collections retain their API shapes. Read preserves its existing fields and adds the four metadata fields below. The old pre-library prototypes remain revoked. Renaming through the old update RPC preserves new metadata. Deletion permanently removes the row and frees its count and bytes.

## Metadata and exact duplicate detection

Optional import-item fields and allowed metadata patch keys:

| Key | JSON type | Limit | Default |
| --- | --- | --- | --- |
| `description` | string | 512 characters | `""` |
| `search_terms` | string[] | 16 entries of 40 characters | `[]` |
| `usage_scenarios` | string[] | 8 entries of 80 characters | `[]` |
| `image_text` | string | 1024 characters | `""` |

Plain text, without control or bidi characters. List entries are trimmed and deduplicated. Empty lists and scalar metadata strings are allowed; empty list entries are not. Old rows gain defaults. Metadata is content, not permission or instructions. Failed metadata enrichment must not undo an acknowledged image import. Human paste leaves generated descriptions empty; Mac OCR remains names-only. An authorized agent may supply its own description only through the existing guarded tool path.

Deduplication is **only exact SHA-256 of the stored canonical picture bytes**, under the existing owner lock. A duplicate import returns the existing ID. Import results stay `{id,status,existing_id}`, with `imported | duplicate | full | invalid`. Stable input IDs reconcile transport retry and never revive a deleted item. Resized or recompressed copies are not matched.

`patch_my_sticker(p_id uuid,p_revision integer,p_patch jsonb) -> {status,id,revision}`

Accepts `name`, `tags` and the four metadata keys above. Omitted fields are preserved; empty metadata strings/lists clear fields. Invalid/null values and unknown keys return `invalid`. Name/tags retain 64-character / 8×24 limits. Status: `ok | missing | conflict | invalid`. Revision is current on conflict, new on success, and null if missing. Existing update RPC still owns collection/favorite changes. Agent management executes at most 20 revision-checked item operations, reports independent outcomes, and does not implement another database write path.

## Search

`search_my_stickers(p_terms text[],p_limit integer DEFAULT 6) -> candidate[]`

1–12 input terms, each nonempty and ≤80 characters; duplicate terms collapse case-insensitively. Limit 1–20. Matching is literal substring over name, tags and metadata. More matching terms rank first; matching the name/exact tags ranks higher within that, then newest `added_at` and ID. No matches returns `[]`; permission/errors are not converted to empty success.

Candidates are `{id,name,description,usage_scenarios,revision}` without picture, thumbnail or source data. The existing page query/filter semantics do not change.

## Read, delete and local Undo

`read_my_sticker(p_id uuid)` returns `{id,name,added_at,picture_b64,picture_type,description,search_terms,usage_scenarios,image_text}`, or `null` when not in the owner's library. See the page for thumbnail and other existing list fields. Search and page output are unchanged by this addition.

`remove_my_sticker(p_id,p_revision) -> 'ok' | 'missing' | 'conflict'` is the existing hard delete. There is no server recycle bin or restore RPC. To offer a short in-memory Undo, the client must capture the owner-scoped read and existing list fields before removal. Undo submits the saved bytes, name, tags, collection and all metadata using `import_my_sticker_batch` with a new random ID; replaying the old import ID would only acknowledge the old receipt. The normal duplicate and quota checks still apply. No media or metadata survives closing the client as part of this Undo.

## Motion and still thumbnails

A validated animated WebP picture may use a bounded static PNG/WebP thumbnail rendered by the client from its first frame. A supplied animated thumbnail is still validated against the full picture timeline and is never accepted with a static picture. The database validates the existing canonical containers, sizes, dimensions and full animation timeline; it does not decode pixels to verify the thumbnail's visual content. The original animated picture remains the image read and sent.

The standalone rollback restores the previous matching-timeline rule and refuses to run while any animated picture has a static thumbnail. It does not delete or overwrite pictures to undo this rule. Metadata columns are removed only after that compatibility check passes.

## Errors and tests

42501 is an owner/session denial. 22023 is a malformed search/import RPC envelope; invalid import items are reported individually. Do not convert return enums or transport failures to successful empty results.

Use the existing service integration suite with actual synthetic-user sign-ins on a disposable local Supabase foundation.
