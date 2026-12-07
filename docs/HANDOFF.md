# Handoff: gh-backup

**Updated:** 2026-12-07 09:13 · **By:** claude · **Branch:** claude/2026-12-07-annotated-tags

## Goal
Every GitHub repo I own has a second home in my own Cloudflare account, verified, and a new repo is picked up with nothing to configure. This repository is public: the deployment's address, password and what it backs up are never written here (they are in the git-ignored `.gh-backup.json`).

## State
Done and running.
- The deployment is connected in **feeder mode**: a computer I own reads GitHub and sends the results; the Worker stores no GitHub credential. Code: `src/feeder.ts`, `src/runs.ts`, `cli/feed.mjs`. Merged to `main` (PR #1 on my fork) and deployed from it.
- Every repo was fed, `verify` matched every branch, tag and pull request head with GitHub, and `verify --deep` restored each backup and ran `git fsck` on it.
- Scheduling lives outside this repo, in `~/projects/claude-setup/bin/cloud-backup` (hourly feed, weekly verify, and a feed right after a repo is created or pushed by a session).
- `npm test`: 43 pass. `npm run typecheck`: clean.

## Next step
1. Nothing is owed. To check the backup: `npm run cli -- status`, then `npm run cli -- verify`.
2. Optional, needs me in a browser: "Switch to a GitHub App" in the dashboard. It gives sync on every push with no computer running, and turns the feeder off by itself.
3. If that happens: close the gap noted in the README, where a pull request opened without a push is only fetched at the next push in GitHub App and token mode (subscribe the app to `pull_request` events).

## Decisions
| Date | Decision | Why |
|---|---|---|
| 2026-12-07 | Feeder mode instead of the CLI's "Token from gh" | That token can write and delete; token mode stores it in D1 in plain text. A GitHub App needs a browser session, which was not available |
| 2026-12-07 | The feeder reuses `container/sync.mjs`, `src/metadata.ts` and `src/storage.ts` | One sync implementation; kept history, LFS and bundles behave the same in every mode |
| 2026-12-07 | Organizations are an explicit local list (`orgs` in `.gh-backup.json`), never taken from memberships | Being a member of an organization is not a reason to list it in a personal backup |
| 2026-12-07 | Each feed fingerprints every repo's refs with `git ls-remote` | `pushed_at` does not change when a pull request is opened from an existing branch |
| 2026-12-07 | No "delete this backup" feature | When GitHub is lost every repo looks gone; a delete endpoint would then reach everything |
| 2026-12-07 | Pull requests go to my fork only | Work for the upstream project was dropped at my request on 2026-12-02 |

## Failed attempts
| Date | Tried | Why it failed |
|---|---|---|
| 2026-12-07 | Running the Worker locally (`cf dev`, `npx vite`) | The Artifacts binding is remote and needs `CLOUDFLARE_API_TOKEN` in a non-interactive shell. Use `fixtures/fake-env.mjs` and the live deployment |
| 2026-12-07 | Sending a feed's requests with the password itself | More than 5 at once from one address trips the sign-in rate limit (429). The CLI now gets a session from `POST /api/session` first |
| 2026-12-07 | Trusting `pushed_at` alone to decide what is due | A pull request opened without a push went unnoticed; `verify` reported `missing refs/pull/N/head` |
| 2026-12-07 | Incremental sync of a repo with annotated tags | Artifacts advertises `refs/tags/x^{}` for a push; `advertisedRefs` kept it, the sync took it for a deleted ref and fell back to a full sync every time. Fixed in `container/relay.mjs` |
| 2026-12-07 | A request seconds after a deploy | It can still reach the previous version ("not found" on a new route). Wait about 20 seconds |

## Facts
Read off a tool, a screen or a service. Each one is a hypothesis: re-check the Source before acting on it.

| Fact | Source (how to re-check) | Checked |
|---|---|---|
| Mode is feeder, every repo backed up, none failing | `npm run cli -- status` (first and last line) | 2026-12-07 |
| The backup matches GitHub ref for ref | `npm run cli -- verify` | 2026-12-07 |
| `gh pr create` in this checkout targets my fork | `gh repo set-default --view` | 2026-12-07 |
| Workers Paid includes 1 GB and 10,000 Artifacts operations a month | https://developers.cloudflare.com/artifacts/platform/pricing/ | 2026-12-07 |

## Checkpoints
- 2026-12-07 ✅ feeder mode built, deployed, first feed of every repo with no failures
- 2026-12-07 ✅ `verify` and `verify --deep` passed for every repo
- 2026-12-07 ✅ live lifecycle test on a throwaway repo: create, push, force-push, branch delete, pull request without a push, repo deleted
- 2026-12-07 ❌ pull request opened without a push was missed; fixed with the refs fingerprint and re-tested live

## Open questions
- None.
