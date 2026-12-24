# Source compatibility declarations

Automated staging consumes `backend-release.json` from each exact merged source tree. A missing or invalid declaration stops the candidate with an error; it is never assumed independent. The declaration does not replace normal tests of the actual combined sources.

Use `{"schema":1,"mode":"independent"}` for an independent change. For a change that depends on a companion source change, use `{"schema":1,"mode":"paired","group":"a-new-unique-group"}` in both source PRs. Use a fresh group for every new dependent change: staging waits until both merged trees declare that group.

Staging is ready only when both merged trees declare `independent`, or both declare `paired` with the same group. A tree declaring `independent` while the other source still declares an older group waits as well, so a change on only one side leaves this file untouched: it keeps the group already declared, and the other source declares that same group when its half merges. Only a dependent pair of changes switches both source PRs to a fresh group together.

Do not put credentials, environment addresses or private source contents here.

The initial declaration bootstraps a shared group. It changes no runtime code, schema, test expectation or installed version. Source merges do not authorize a production release.
