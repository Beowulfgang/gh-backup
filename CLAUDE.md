# gh-backup

## Charter
- **Goal:** Every GitHub repo I own has a second home in my own Cloudflare account, so losing GitHub (a ban, a deleted repo, a force-push) loses nothing.
- **Who uses it:** me
- **Done (v1):**
  - [x] Every repo I own is backed up and matches GitHub ref for ref (`npm run cli -- verify`)
  - [x] A new repo is picked up with nothing to configure
  - [x] The backup stores no GitHub credential (feeder mode)
  - [ ] Optional: a read-only GitHub App, for sync on every push without a computer running
- **Out of scope:** pull requests to the upstream project unless I ask; work repositories
- **Status:** maintained
- **Stack:** Cloudflare Worker (TypeScript), D1, R2, Artifacts, a git container; a dependency-free Node CLI
- **Testing:** unit + live — run: `npm test && npm run typecheck`; against the real backup: `npm run cli -- verify`
- **CI:** off
- **Voice input:** no
- **Runs where:** Cloudflare (Worker); the feeder runs on my Mac, scheduled from `~/projects/claude-setup/bin/cloud-backup`
- **Model:** sonnet
- **Visibility:** public (a fork of a public project)
- **Sensitive:** the code is public; the deployment is not. Its address, password and anything about what it backs up never go into this repo

## Project notes
- **This repo is public.** No deployment URL, account id, organization name or repository list in code, docs, commits or PR text. They live in the git-ignored `.gh-backup.json`.
- **Pull requests go to my fork, never upstream.** `gh repo set-default` must name my fork in this checkout; pass `--repo <my fork>` to `gh pr create` anyway.
- **Deploy:** `npm run cli -- deploy` (Docker must be running; the Cloudflare account comes from `CLOUDFLARE_ACCOUNT_ID`). A request in the first seconds after a deploy can still reach the old version.
- **GitHub is connected in feeder mode.** Never switch to "Token from the gh CLI": that token can write and delete. The supported upgrade is the read-only GitHub App ("Switch to a GitHub App" in the dashboard), which turns the feeder off by itself.
- **The same sync code runs in three places:** the container (`container/sync.mjs`), the Workflow (`src/workflow.ts`) and the feeder (`cli/feed.mjs`). Run bookkeeping they share is in `src/runs.ts`. Anything under `src/` that the feeder imports must load in plain Node: no parameter properties, no `cloudflare:` imports.
- **Never delete from the backup to tidy up.** A repo that leaves GitHub is kept on purpose.
