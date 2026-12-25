# Releases that run outside a transaction

A release file that starts with `-- gugu:transaction off` holds exactly one statement: `CREATE INDEX CONCURRENTLY IF NOT EXISTS` or `ALTER TABLE ... VALIDATE CONSTRAINT`. The installer commits the preceding work, sends the statement on its own, checks the result, and only then records the release. An index must be `indisvalid` and `indisready` (`pg_index`) afterwards; a constraint must be `convalidated` (`pg_constraint`). A second statement in the same file is refused: a multi-statement request would put both in one implicit transaction. An official wrapper must use the matching installer. The whole installation is therefore not one atomic transaction: a failed build keeps the committed ordinary changes and leaves its own release unrecorded.

Add a CHECK to a large table in two releases: `ADD CONSTRAINT ... NOT VALID` in an ordinary one (it takes `ACCESS EXCLUSIVE`, but scans nothing and enforces new writes at once), then the validation, which scans with `SHARE UPDATE EXCLUSIVE` and lets reads and writes continue.

Put a function that reads a new index in a later release than the index.

## Failure and retry

Run the installer again; no manual repair is needed. A cancelled or failed concurrent build leaves an INVALID index, which `IF NOT EXISTS` alone would silently keep. The installer drops it and builds it again, but only when it is invalid, has this release's name on this release's table, and no session is building it. An index of that name on another table, valid or not, stops the installation: rename or remove it, then run the installer again. It never drops a valid index: one whose ledger write was interrupted is reused, and so is a completed validation. Do not delete or edit ledger rows.

A build waits for every older transaction that wrote the table, and at its end for every older snapshot. The installer ends each such wait after 60 seconds with `55P03`. Find the transaction, let it end, then run the installer again:

```sql
SELECT pid, usename, application_name, state, now() - xact_start AS open_for
FROM pg_stat_activity
WHERE xact_start IS NOT NULL AND pid <> pg_backend_pid()
ORDER BY xact_start;
```

On Supabase Cloud each statement can run on a connection of its own; there the project's statement timeout ends the wait.

A failed validation leaves the CHECK enforced as `NOT VALID`. Inspect the constraint and the failing rows, then rerun the same source.

Lock behavior is documented in PostgreSQL's [CREATE INDEX](https://www.postgresql.org/docs/17/sql-createindex.html), [ALTER TABLE](https://www.postgresql.org/docs/17/sql-altertable.html) and [explicit locking](https://www.postgresql.org/docs/17/explicit-locking.html) references.
