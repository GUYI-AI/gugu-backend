# Maintainers

Notes for people with write access to this repository.

## Approving workflow runs for outside pull requests

Pull requests from forks only run workflows after a maintainer approves them (repository setting: require approval for all outside contributors). Some CI jobs run on this repository's self-hosted runners. A `pull_request` run uses the workflow files from the pull request itself, so a fork that edits `runs-on` can send its code to those runners once approved.

- **Never approve a workflow run for a fork pull request that changes any file under `.github/` or `scripts/ci/runner-labels.mjs`.** The latter is the check that keeps jobs on the right runners; a relaxed copy would stop guarding the next run. Review such changes from forks by reading them, or ask the contributor to split them out.
- For any other fork pull request, approve a run only after reading the change: approval runs the pull request's code on this repository's runners.
- The unmodified workflows send fork pull requests to GitHub-hosted runners and use no `pull_request_target`, `workflow_run` or comment-triggered events. `scripts/ci/runner-labels.mjs` checks the allowed triggers and runner labels on every change; keep fork pull requests off self-hosted runners when you edit a workflow.
- Secrets live only in the `source-sync` environment, which admits the `dev` and `main` branches. Do not add repository-level secrets.
