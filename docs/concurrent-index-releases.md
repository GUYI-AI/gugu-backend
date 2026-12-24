# Releases that run outside a transaction

A release file that starts with `-- gugu:transaction off` holds exactly one statement: `CREATE INDEX CONCURRENTLY IF NOT EXISTS` or `ALTER TABLE ... VALIDATE CONSTRAINT`. The installer commits the preceding work, sends the statement on its own, checks the result, and only then records the release. An index must be `indisvalid` and `indisready` (`pg_index`) before and after; a constraint must be `convalidated` (`pg_constraint`). A second statement in the same file is refused: a multi-statement request would put both in one implicit transaction. An official wrapper must use the matching installer. The whole installation is therefore not one atomic transaction: a failed build keeps the committed ordinary changes and leaves its own release unrecorded.

Add a CHECK to a large table in two releases: `ADD CONSTRAINT ... NOT VALID` in an ordinary one (it takes `ACCESS EXCLUSIVE`, but scans nothing and enforces new writes at once), then the validation, which scans with `SHARE UPDATE EXCLUSIVE` and lets reads and writes continue.

Put a function that reads a new index in a later release than the index.

## Failure and retry

Inspect the index before retrying:

```sql
SELECT c.oid::regclass, i.indisvalid, i.indisready, pg_get_indexdef(c.oid)
FROM pg_class c JOIN pg_index i ON i.indexrelid=c.oid
WHERE c.oid=to_regclass('<schema>.<index>');
```

A cancelled or failed concurrent build can leave an INVALID index. `IF NOT EXISTS` alone would silently keep it, so installation fails with an explicit instruction instead. After confirming no index build is active (`pg_stat_progress_create_index`), remove the invalid index outside a transaction with `DROP INDEX CONCURRENTLY`, then rerun the same deployment. A valid index whose ledger write was interrupted is reused on retry, and so is a completed validation. Do not delete or edit ledger rows.

A failed validation leaves the CHECK enforced as `NOT VALID`. Inspect the constraint and the failing rows, then rerun the same source.

Lock behavior is documented in PostgreSQL's [CREATE INDEX](https://www.postgresql.org/docs/17/sql-createindex.html), [ALTER TABLE](https://www.postgresql.org/docs/17/sql-altertable.html) and [explicit locking](https://www.postgresql.org/docs/17/explicit-locking.html) references.
