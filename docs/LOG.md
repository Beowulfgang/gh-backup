# Log

- 2026-12-04: deployed from the upstream project; GitHub not connected yet
- 2026-12-07: feeder mode — a computer I own reads GitHub and sends the results, so the deployment stores no GitHub credential (`src/feeder.ts`, `src/runs.ts`, `cli/feed.mjs`; CLI `feed`, `verify`, `deploy`). First feed backed up every repo; `verify --deep` restored and checked each one. Found and fixed live: the password rate limit tripping under a feed's parallel requests (API sessions), and pull requests opened without a push going unnoticed (refs fingerprint per feed). 42 tests — next: optional read-only GitHub App for sync on push; wikis and release assets are still unconfirmed in feeder mode
- 2026-12-07: cost written down (Workers Paid includes 1 GB and 10,000 Artifacts operations a month; verify weekly, not daily); handoff added — next: optional GitHub App
- 2026-12-07: fixed incremental sync for repos with annotated tags (Artifacts advertises the peeled `^{}` entry for a push; it was taken for a deleted ref and every sync fell back to a full one). 43 tests — next: optional GitHub App
