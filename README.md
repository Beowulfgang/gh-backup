# gh-backup

A personal, self-hosted backup of your GitHub repositories that runs entirely in your own Cloudflare account.

If GitHub suspends your account tomorrow, you still have every branch, tag, pull request head, issue, review, release and LFS object, and you can `git clone` all of it straight from Cloudflare.

> **Status: early, but working.** A first live run backed up 60 repositories into Cloudflare Artifacts, and every branch and pull request head was verified identical to GitHub. Several features have not run against live services yet; see [Testing status](#testing-status) for what is confirmed and what you can help test. Artifacts and the `cf` CLI are both in beta.

## What gets backed up

| What | Where it goes |
| --- | --- |
| Full git history: all branches, tags and pull request heads | [Cloudflare Artifacts](https://developers.cloudflare.com/artifacts/), one repo per GitHub repo |
| Wikis | Artifacts, as `<repo>.wiki` |
| Git LFS objects (all history, not just current files) | R2, content-addressed under `lfs/` |
| Issues, pull requests, reviews, comments, labels, milestones | R2, one JSON file per item under `meta/<repo id>/` |
| Releases and their downloadable assets | R2, same prefix |
| Repos too big for Artifacts (over 1 GB, or any file over 32 MB) | R2, as complete `git bundle` files (newest 3 kept; each carries the kept snapshots of the one before) |

## It never mirrors destruction

A plain mirror would copy a force-push or a deleted branch and destroy the very history you wanted to keep. This does not:

- **Force-pushed branches and moved tags**: the old commit is kept under `refs/backup/rewritten/<timestamp>/…` before the branch is updated.
- **Deleted branches and tags**: moved to `refs/backup/deleted/<timestamp>/…`.
- **Repos that vanish from GitHub** (deleted, access revoked, or your account banned): marked "gone from GitHub · kept". The backup is frozen and nothing is ever deleted automatically.
- **GitHub refusing the app entirely**: the dashboard shows a banner with the date it started, and every backup stays as it was.

## Browse your code without GitHub

Every repository in the dashboard has a **Browse code** view that reads straight from the backup:

- A file tree down the left that opens folders as you click them, and switches files in place without reloading the page (back and forward still work).
- A picker for branches, tags, pull request heads and the kept snapshots of rewritten or deleted history.
- File view with line numbers and syntax highlighting, image previews, and a Raw link.
- READMEs and other Markdown files rendered, with relative links and images pointing at the backed-up files.
- Commit history per branch, and browsing the tree as of any commit.

Highlighting runs in your browser from a script served by your own Worker. The one thing that can reach a third party is an image a README or issue links to on another site: your browser loads it from there, as it would on GitHub. Repositories stored as bundles (too large for Artifacts) cannot be browsed.

The rest of the backup is browsable too, from tabs on each repository:

- **Issues** and **Pull requests**: searchable lists, and each thread with its description, comments, reviews and review comments. A pull request links to its code as it was.
- **Releases**: notes and downloadable assets.
- **Wiki**: browsed like code, with its home page rendered.

The dashboard has a filter box (press `/`) and quick filters for backed up, failing, off and gone.

## Choosing what to back up

Every repository has its own on/off switch in the dashboard. What a repository starts out as is decided once, when it is first discovered, by its account's settings:

- **Automatically import new repos**: *All*, or *Public* and *Private* separately. When on, a repository that appears later is backed up without you doing anything. When off, it is listed and waits for you to switch it on.
- **Include forks**: whether automatic import also takes forks.
- **Back up all** / **Stop all**: switch every repository the account has right now. Stopping keeps the existing backups.

These are set per account and per organization. Out of the box your own account imports everything except forks, and every other account or organization imports nothing until you say so.

The dashboard follows your system's light or dark setting; the **Theme** button in the top corner overrides it.

## Requirements

- A Cloudflare account on the **Workers Paid** plan (Artifacts and Containers both need it).
- **Docker** (Docker Desktop, or Colima with the `docker-buildx` plugin) running locally when you deploy from your terminal. The one-click button builds in Cloudflare instead.
- **Node.js 22.18+**. The Cloudflare CLI (`cf`) is installed with the project.
- Optional: the [GitHub CLI](https://cli.github.com/) if you want to connect GitHub with its token.

## Deploy

### One click

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Tim-Ferguson/cf-github-auto-backup)

Cloudflare copies this repo into your account, asks you for an `ADMIN_PASSWORD`, and builds and deploys everything. Then open the Worker URL, enter the password, click **Create the GitHub App**, and choose what to bring in.

> The button has not been confirmed end to end yet (see [Testing status](#testing-status)). If it fails, use the CLI below, which is tested against a live account.

### From your terminal

```sh
git clone https://github.com/Tim-Ferguson/cf-github-auto-backup && cd cf-github-auto-backup
npm install
npm run cli
```

The CLI walks you through everything and then becomes your control panel:

1. **Checks this machine**: Node, Docker, the `cf` CLI.
2. **Cloudflare**: signs you in with the browser (`cf auth login`), or takes an API token and account ID and saves them to a git-ignored `.env`. If `CLOUDFLARE_API_TOKEN` is already set, it just uses it.
3. **Password**: generates one or takes yours, and saves it to a git-ignored `.gh-backup.json`.
4. **Deploys** the Worker, D1 database, R2 bucket and container with `cf deploy`, uploading the password as a secret in the same step.
5. **GitHub**: pick one of the three ways below.
6. **What to back up**: switch organizations and forks on or off.

### Locked until you set a password

The deployment is protected by the `ADMIN_PASSWORD` secret from its very first request. There is no window in which someone who finds the URL could claim it:

- **No password set** (or one shorter than 12 characters): every page answers "This deployment is locked". Nothing can be configured by anyone.
- **Password set**: connecting GitHub, the dashboard and the CLI all require it.
- **Forgot it?** Set a new `ADMIN_PASSWORD` under the Worker's **Settings → Variables and Secrets** in the Cloudflare dashboard.

Once the GitHub App exists you can also sign in with GitHub; only the account that created the app is let in.

### Changing the address

The address is `https://<name>.<your account>.workers.dev`, and the name defaults to `gh-backup`, which is easy to guess. To change it, or if the address has been shared somewhere it should not have been:

```sh
npm run cli -- move              # picks a random name such as gh-backup-3f9a1c2e
npm run cli -- move my-own-name
```

This deploys under the new name, checks it, and removes the old Worker. Backups, settings and the password are untouched, because storage is named independently of the Worker. The name is saved in `.gh-backup.json`, so later deploys from that folder keep using it. With a GitHub App, push notifications are re-pointed automatically; GitHub only lets you change the app's Callback URL and Setup URL by hand, and the CLI prints exactly what to paste.

### Connecting GitHub

| | GitHub App (recommended) | Feeder | Token from `gh` | Pasted token |
| --- | --- | --- | --- | --- |
| How | Finishes in the browser | `npm run cli -- feed` on a computer you own | Uses `gh auth token` (runs `gh auth login` if needed) | Paste a personal access token |
| Credential stored in the deployment | The app's private key (read-only) | **None** | Your `gh` token | The token you paste |
| Access | Read-only, only where you install it | Your `gh` sign-in, used on your computer only | Whatever your `gh` sign-in can do, including write | Whatever you grant; fine-grained read-only is best |
| Sync on push | Yes, by webhook | When the feeder runs (hourly is plenty) | No, every 6 hours | No, every 6 hours |
| Needs | Nothing running at home | That computer switched on | Nothing running at home | Nothing running at home |
| Dashboard sign-in | Password or GitHub | Password | Password | Password |

A token is stored in your D1 database. You can start with a token or a feeder and switch to a GitHub App later from the dashboard; creating the app removes the stored token and turns the feeder off.

### Feeder: back up without storing any GitHub credential

The other three ways all leave something in the deployment that can read GitHub. That is fine for a read-only GitHub App. It is a poor trade when the only sign-in you can use without a browser is your `gh` token: that token can usually write to and delete every repository you can reach, including your employer's, and token mode keeps it in D1 in plain text.

In feeder mode the reading happens on your own computer:

```sh
npm run cli -- feed            # list GitHub, sync whatever changed since the last feed
npm run cli -- feed <repo>     # sync one repository now
npm run cli -- feed --all      # look at every repository, changed or not
npm run cli -- verify          # compare every branch, tag and pull request head with GitHub
npm run cli -- verify --deep   # also restore each backup and have git check every object
```

- The first `feed` connects the deployment to your GitHub account. Nothing else is needed.
- The token comes from `gh auth token` (or `GH_BACKUP_GITHUB_TOKEN`), stays in memory, and is sent only to GitHub. The deployment receives git objects, the same issue and pull request JSON as in the other modes, and the list of repositories reduced to the eight fields it stores.
- It runs the same code as the Worker and its container (`container/sync.mjs`, `src/metadata.ts`, `src/storage.ts`), so force-pushed and deleted history is kept in exactly the same way, and LFS objects and oversized repositories are handled too.
- It backs up everything **your own account** owns. Organizations are never taken from your memberships: name the ones you want with `--orgs a,b`, the `GH_BACKUP_ORGS` variable, or `"orgs": ["a", "b"]` in `.gh-backup.json`. As in the other modes, an organization's repositories start switched off until you switch them on.
- Run it on a schedule (cron, launchd, a systemd timer). A feed with nothing to do is a handful of small requests. Only one feed runs at a time, and a feed that was killed is picked up by the next one.
- The dashboard says when the last feed arrived and shows a warning once none has for 26 hours. **Sync now** and **Sync everything now** mark repositories to be fetched again on the next feed.

### Everyday commands

```sh
npm run cli                    # interactive menu
npm run cli -- status          # what is backed up, what is failing
npm run cli -- accounts        # auto-import settings per account, and single repos on or off
npm run cli -- sync [repo]     # sync everything, or one repo
npm run cli -- feed [repo]     # feeder mode: sync from this computer (see Feeder)
npm run cli -- verify [repo]   # compare the backup with GitHub, ref by ref
npm run cli -- deploy          # deploy this folder's code to the existing deployment
npm run cli -- discover        # refresh the repo list from GitHub
npm run cli -- clone [repo]    # print a ready-to-paste clone command (downloads the bundle of an oversized repo)
npm run cli -- restore [repo]  # put a backup back on GitHub (see Restoring)
npm run cli -- move [name]     # change the Worker's name and address, keeping all data
npm run cli -- open            # open the dashboard
```

To drive a deployment from another machine or from CI, set `GH_BACKUP_URL` and `GH_BACKUP_PASSWORD` instead of using `.gh-backup.json`.

### Plain `cf`

```sh
cf auth login
echo 'ADMIN_PASSWORD=<at least 12 characters>' > .env.deploy    # git-ignored
cf deploy --secrets-file .env.deploy; rm .env.deploy
```

Then open the Worker URL, sign in with the password and click **Create the GitHub App**. To add an organization later, use **Add account or org** in the dashboard, then switch that organization on.

## How it works

```
cron (every 6 h) ─┐
push webhook ─────┼─▶ Worker ─▶ Workflow (one per repo) ─▶ Container: git fetch + git push ─▶ Artifacts
dashboard ────────┘                      │
                                         ├─▶ GitHub LFS API ─▶ R2
                                         └─▶ GitHub REST API ─▶ R2 (issues, PRs, releases…)
```

- **Worker** (`src/index.ts`): dashboard, GitHub App setup and sign-in, webhook receiver, cron, and the JSON API the CLI talks to.
- **Code browser** (`src/code.ts`, `src/markdown.ts`): reads trees, files and commits through the Artifacts binding. Repository content is treated as untrusted: Markdown HTML is rebuilt from an allowlist, the pages allow no inline script or forms, and raw files are served sandboxed.
- **CLI** (`cli/gh-backup.mjs`): setup wizard and control panel. Plain Node, no dependencies.
- **Workflow** (`src/workflow.ts`): one durable, retried run per repository. Skips the git step when nothing was pushed since the last sync.
- **Container** (`container/`): Alpine, git and a few hundred lines of Node. A sync is *incremental*: it compares the refs on both sides, asks GitHub for only the objects the backup lacks, and hands exactly those to Artifacts along with the ref updates, keeping anything that was rewritten or deleted. A push of one commit moves one commit's worth of data, however large the repository. A *full* sync, which downloads the existing backup first, is used for the first sync, for repos too large for Artifacts, and automatically whenever the incremental path cannot finish. Credentials are passed through the environment, never the command line.
- **Feeder** (`cli/feed.mjs`, `src/feeder.ts`, optional): the same sync, run on your computer instead of in the Workflow and container, writing through password-protected `/api/feeder/*` endpoints. `src/runs.ts` holds the run bookkeeping both share.
- **D1**: settings, the repo list and run history. **R2**: everything that is not git.

Syncs run on every push (bursts collapse into one per two minutes), every 6 hours for anything that changed, and at least daily for metadata. Change the schedule in `cloudflare.config.ts`.

## Restoring

### Back to GitHub in one command

Sign the `gh` CLI in to the account you want to restore into (a new one, if the old one is gone), then:

```sh
gh auth login
npm run cli -- restore <repo>              # asks where to put it
npm run cli -- restore <repo> --dry-run    # shows what it would do, changes nothing
```

It creates the repository, then pushes or recreates:

- every branch and tag, plus the kept snapshots of rewritten or deleted history as branches named `backup/…`
- LFS objects (needs `git-lfs` installed) and the wiki
- issues with their labels and comments, keeping their original numbers
- pull requests as closed issues titled `[PR] …`, holding the description, reviews and review comments
- releases and their assets

Options: `--to owner/name`, `--private` or `--public`, `--skip-issues`, `--skip-releases`, `--resume` (continue an interrupted restore into the same repository), `--yes`.

Kept snapshots hold history that was deliberately rewritten or deleted, which is often how a leaked secret was removed. They are restored to private repositories, and left out of public ones unless you add `--include-snapshots`.

What GitHub cannot take back: restored items are authored by you (original authors and dates are written into each one, without @-mentioning anyone), pull requests are not real pull requests, and stars, reactions, milestones, assignees, settings, secrets, webhooks and Actions history are not restored. Issue restore is slow on purpose: GitHub allows roughly 500 created items an hour, so the CLI paces itself and pauses when it nears that.

### By hand

Open a repository in the dashboard and click **Create a 1-hour clone token**. You get a ready-to-paste command:

```sh
git clone --mirror https://x:<token>@<account>.artifacts.cloudflare.net/git/gh-backup/<owner>--<repo>.git
```

To move the repo to a new home:

```sh
cd <owner>--<repo>.git
git push --mirror <new remote>
```

`--mirror` matters: a normal clone only takes branches and tags, and would leave `refs/pull/*` and `refs/backup/*` behind.

Everything else is plain files in the R2 bucket `gh-backup-data`:

- `meta/<repo id>/issues/<number>.json` and friends are the raw GitHub API objects. (Backups first made before storage was keyed by id stay under `meta/<owner>/<repo>/`.) The dashboard's repository page shows the exact location.
- `lfs-manifests/<repo id>.json` lists a repo's LFS objects; each one is at `lfs/<first two hex chars>/<oid>`. To restore, copy them into `.git/lfs/objects/<aa>/<bb>/<oid>` of a clone and run `git lfs checkout`.
- `bundles/<repo id>/<timestamp>.bundle` restores with `git clone --mirror <file>`.

## Security notes

- The GitHub App is read-only and its private key lives in your D1 database, inside your Cloudflare account.
- The dashboard, the setup page and the `/api/*` endpoints all require the `ADMIN_PASSWORD` secret; the GitHub account that created the app can also sign in with GitHub. Keep `.gh-backup.json` private.
- Wrong passwords are rate limited: 5 per address in 15 minutes, and 300 an hour across all addresses, for both the sign-in form and the API. A sustained attack can therefore pause password sign-in and the CLI for everyone until it stops; sign-in with GitHub keeps working.
- Changing `ADMIN_PASSWORD` signs out every existing session.
- The owner and every account are tracked by GitHub's numeric id, not by name, so a renamed or re-registered username cannot inherit access or settings.
- Each backup is stored under the repository's id, so a new repository that reuses an old name gets its own backup.
- In token mode the GitHub token sits in D1 in plain text and may carry write access. Prefer the GitHub App, a fine-grained read-only token, or the feeder, which stores no GitHub credential at all.
- The feeder endpoints are part of the password-protected API. They can only write where a sync writes (`meta/`, `lfs/`, `lfs-manifests/` and `bundles/` in R2, and the backups in Artifacts), and they are refused outright on a deployment that has a GitHub App or a token.
- The CLI trades the password for a two-hour session before a feed, signed with a key that includes the password. Changing `ADMIN_PASSWORD` ends every such session.
- The app is created as *public* because GitHub only allows private apps to be installed on the account that owns them, which would rule out organizations. If a stranger installs it, their account appears in your dashboard switched off and nothing of theirs is backed up unless you turn it on.
- To start over, delete the rows in the `config` table (`cf d1 query <database id> --sql "DELETE FROM config"`) and delete the app on GitHub.

## Cost

You pay Cloudflare directly: Workers Paid ($5/month), plus Artifacts storage and operations, R2 storage and container run time beyond their included amounts.

Artifacts is the part to watch. When this was written, Workers Paid included 1 GB of storage and 10,000 operations a month, then $0.50 per GB and $0.15 per 1,000 operations. A clone, fetch or push is one operation; creating a token is a fifth of one; reading files in the code browser a hundredth. In practice a sync is about 3 operations per changed repository and `verify` about 1 per repository, so verifying a hundred repositories every day would use a third of the allowance by itself: weekly is plenty. A feeder run that finds nothing to do uses none, because it only asks GitHub. For a typical personal account (a few hundred small repos) the git container runs for seconds per changed repo. Check current pricing for [Artifacts](https://developers.cloudflare.com/artifacts/platform/pricing/), [R2](https://developers.cloudflare.com/r2/pricing/) and [Containers](https://developers.cloudflare.com/containers/pricing/).

## Development

```sh
npm test            # git mirroring scenarios against local repos, the feeder end to end against a fake Worker environment, plus crypto
npm run typecheck
cf dev              # needs Docker
GH_BACKUP_NO_CONTAINER=1 cf dev   # dashboard only, no Docker
```

## Testing status

### Confirmed on a live deployment

One real run, on one personal account, set up with the CLI and a GitHub App:

- **Deploy from a terminal** with `npm run cli` (macOS, Colima with the `docker-buildx` plugin).
- **Password lock**: the right password signs in, a wrong one is refused, and the setup page is unreachable without it.
- **GitHub App setup** from the dashboard, then discovery of 60 owned non-fork repositories.
- **Full backup of all 60** into Artifacts with no failures, about 370 MB of git data. Empty repositories stay empty.
- **Every ref verified**: all 100 branches and 55 pull request heads (`refs/pull/*`) in Artifacts were compared with GitHub and matched.
- **Restore**: a repository cloned back from Cloudflare with the dashboard's clone command was complete and matched GitHub.
- **Metadata**: issues, pull requests, comments and labels were written to R2.
- **Kept history, end to end**: a temporary branch was pushed, force-pushed and then deleted on a real repository, with a sync after each. The force-push moved 702 bytes and kept the overwritten commit under `refs/backup/rewritten/…`; the deletion moved nothing and kept the branch under `refs/backup/deleted/…`. A fresh clone of the backup contained both commits, with the original file content, and passed `git fsck`.
- **Incremental sync**: against real GitHub and a scratch Artifacts repo, a hand-built partial fetch and push produced a backup that matched GitHub and passed `git fsck`. That run also confirmed Artifacts accepts `refs/backup/*` and `refs/pull/*`, non-fast-forward updates and ref deletions, and refuses an update whose expected old value is stale.
- **A code review's fixes** (see the commit history): the live deployment was migrated in place with all 60 repositories still on, none marked gone, and syncs succeeding afterwards. The rate limiter held against 50 simultaneous guesses in a local test. The bundle-seeding fix is covered by a local test only.
- **Theme toggle, per-repository switches and auto-import settings**: checked in headless Chrome against the live deployment.
- **Changing the address**: `move` redeployed a live instance under a new name with all 60 backups intact, removed the old Worker, re-pointed the GitHub webhook, and a full sync then succeeded on the new one.
- **Sign-in rate limit** (tested locally, since testing it live would lock out the tester): the sixth wrong password from an address is refused for 15 minutes, other addresses are unaffected, and a correct password resets the count.
- **Dashboard filter**: search and the status filters, checked in headless Chrome.
- **Issue and pull request browser**: lists, search and thread pages rendered from a real backup.
- **Restore, dry run only**: `restore --dry-run` fetched a real backup and planned the restore correctly.
- **Code browser**: file tree, file view, raw download, rendered README, commit history, browsing at a commit and the pull request picker all returned correct pages from real backups. A headless Chrome run confirmed the sidebar tree, in-place file switching, the back button and syntax colouring.

### Feeder mode, confirmed on a live deployment

A second real run, on another personal account, with the deployment fed from a Mac (the `gh` CLI's own sign-in, on an hourly schedule) and no GitHub credential stored:

- **First feed of 87 repositories** across one user account and two organizations, forks included, in about five minutes with no failures: about 460 MB of git data.
- **Every ref verified, and every backup restored**: `verify` matched all 253 branches, tags and pull request heads with GitHub. `verify --deep` then cloned each of the 87 backups back from Cloudflare, ran `git fsck` on it, and compared again.
- **Repositories too large for Artifacts**: three (one of 97 MB, two with a file over 32 MB) were stored as bundles in R2, the largest uploaded in parts. Their refs were verified from the bundle header and each bundle was restored and checked.
- **Git LFS**: one repository's LFS object was copied to R2.
- **Incremental sync through the feeder**: a push moved only the new commit; a force-push kept the overwritten commit under `refs/backup/rewritten/…` (the kept ref was read back and matched the lost commit); a deleted branch was kept under `refs/backup/deleted/…`.
- **A pull request opened without a push**: this first went unnoticed, because GitHub's `pushed_at` does not change, and `verify` reported the missing `refs/pull/N/head`. Each feed now compares a fingerprint of every repository's refs, and the same scenario is picked up by the next feed.
- **A new repository**: created on GitHub and backed up by the next feed with nothing configured.
- **A repository deleted on GitHub**: shown as "gone from GitHub · kept" after the next feed, and still cloneable from Cloudflare.
- **Dashboard in feeder mode**: the "fed from your computer" note, the repository pages, code browser and pull request list, and **Sync now** being honoured by the next feed.
- **Annotated tags**: Artifacts lists what each annotated tag points at (`refs/tags/v1^{}`) when it advertises for a push. The incremental sync took that for a ref the source had deleted, failed, and fell back to a full sync every time for such repositories. Nothing was lost, but nothing was incremental either. Fixed, and the four affected repositories now sync incrementally.
- **Sign-in rate limit under load**: a feed sends many requests at once; with the password itself that tripped the per-address limit, so the CLI now trades the password for a session first.

Still unconfirmed for feeder mode: wikis (none of these repositories has one), release assets, and switching a fed deployment over to a GitHub App.

In GitHub App and token mode the pull-request case above is still open: a pull request opened from a branch that was already pushed is fetched at that repository's next push.

### Covered by local tests only

These work against local git repositories in `npm test` but have not run against real Artifacts yet (the feeder's own tests run both sides, `cli/feed.mjs` and the `/api/feeder` endpoints, against a fake Worker environment in `fixtures/`):

- Reusing a deleted branch name as a folder (`foo` deleted, `foo/bar` created).
- Detecting LFS pointers across all history.
- Falling back to a git bundle when a repo exceeds the Artifacts limits.
- Refusing to touch the backup when the source has vanished.

### Not tested at all: help wanted

If you try any of these, please open an issue with what happened, good or bad.

| What to try | How | What should happen |
| --- | --- | --- |
| **Restore to GitHub** | `npm run cli -- restore <repo>` into a spare account or a throwaway name | A new repository with history, issues (same numbers), `[PR]` issues, releases, wiki and LFS. Only the dry run has been exercised; the part that writes to GitHub has never run. |
| **Releases and wiki browsing** | Open the Releases and Wiki tabs on a repo that has them | Release notes with downloadable assets; wiki pages browsable with the home page rendered. |
| **One-click deploy** | Click the Deploy to Cloudflare button above | Cloudflare asks for `ADMIN_PASSWORD`, builds the container and deploys. Unknown: whether the button accepts `cloudflare.config.ts` instead of a Wrangler config, and whether its build token can create the container and Artifacts resources. |
| **Git LFS** | Back up a repo that uses LFS | Objects land in R2 under `lfs/`, listed in `lfs-manifests/<repo id>.json`. |
| **A large repo** | Back up one over 1 GB, or with a file over 32 MB | It is stored as `bundles/<repo id>/<timestamp>.bundle` in R2 and the dashboard marks it "bundle". |
| **A big first push** | Back up a repo of several hundred MB | It succeeds. Unknown: whether very large pushes need `http.postBuffer` tuning. |
| **Wikis** | Back up a repo with wiki pages | A second Artifacts repo named `<owner>--<repo>.wiki`, with its own clone command. |
| **Tags and releases** | Back up a repo with tags, releases and release assets | Tags are in the clone; releases and assets are under `meta/<owner>/<repo>/` in R2. |
| **Many issues** | Back up a repo with thousands of issues or pull requests | All are stored. Unknown: a first run with tens of thousands may exceed the default Workflow step budget; later runs are incremental. |
| **Organizations** | Install the app on an org and switch it on | Its repos are listed and backed up; nothing happens until you switch it on. |
| **Forks and single-repo switches** | Turn on "Include forks", or switch one repo on or off | Only the selected repos change. |
| **Token mode** | In the CLI, connect GitHub with the `gh` token or a pasted token instead of the app | Repos are discovered and backed up every 6 hours, with no push webhooks. |
| **Sync on push** | Push to a backed-up repo (GitHub App mode) | A sync starts within a couple of minutes, with trigger "push" in the repo's run list. |
| **Losing access** | Uninstall the app from an account, or remove a repo from it | The repos show "gone from GitHub · kept" and stay cloneable from Cloudflare. |
| **Long repo names** | Back up a repo whose `owner/repo` is longer than 56 characters | It works under a truncated Artifacts name. The 56-character cap is a guess at Artifacts' limit. |
| **Code browser** | Open **Browse code** on repos with unusual content: huge files, binaries, submodules, symlinks, non-UTF-8 text, thousands of branches | Pages load, large or binary files offer Raw instead of rendering. Each page view costs a few Artifacts operations. |
| **README rendering** | Open a repo whose README uses a lot of raw HTML, badges and relative images | It renders close to GitHub. Anything scripted, styled or form-like is stripped by design; report anything that looks wrong or gets through. |
| **Other platforms** | Deploy from Linux or Windows, or with Docker Desktop | The CLI has only been run on macOS with Colima. |

## License

MIT
