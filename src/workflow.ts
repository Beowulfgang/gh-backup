import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { getAccount, getRepo, updateRepo } from "./db.ts";
import { gitBasicAuth, loadDeployment, tokenFor } from "./github.ts";
import { d1Indexer, type PageResult, regroupFlatComments, RESOURCES, syncMetadataPage } from "./metadata.ts";
import { type GitRunner, runnerFor } from "./runner.ts";
import { artifactsTarget, beginRun, bundleKey, cursorNow, failRun, finishRun, type GitResult, MAX_BLOB_BYTES, MAX_REPO_BYTES, recordGit } from "./runs.ts";
import { copyLfsObjects, latestBundle, lfsKey, type LfsObject, lfsManifestKey, lfsPendingKey, pruneBundles, putRanged } from "./storage.ts";

export interface BackupParams {
	repoId: number;
	trigger: string;
	force: boolean;
}

// Poll quickly at first, then back off so long clones stay well inside the
// per-instance step budget. 250 polls cover a little under four hours.
const MAX_POLLS = 250;
const pollSeconds = (i: number) => (i < 6 ? 5 : i < 30 ? 15 : 60);
const LFS_BATCH = 20;
const BUSY = "another sync of this repository is still running";
const MAX_META_PAGES = 2000;
const MAX_RATE_LIMIT_WAITS = 8;

interface RunnerStatus {
	id?: string;
	state: "idle" | "running" | "done" | "error";
	phase?: string;
	result?: GitResult;
	error?: { code: string; message: string };
}

interface GitJob {
	label: string;
	jobId: string;
	sourcePath: string;
	artifactsName: string;
	description: string;
	defaultBranch: string | null;
	pulls: boolean;
	/** Missing sources are expected for wikis that were never created. */
	optional: boolean;
	/** R2 key of a bundle that holds the existing backup, for repos too large for Artifacts. */
	seedBundle: string | null;
	/** GitHub API base for this repo, used to tell a fast-forward from a rewrite. */
	api: string | null;
	/** Size of the backup so far, so growth past the target's limit is noticed. */
	knownSizeBytes: number;
}

export class BackupWorkflow extends WorkflowEntrypoint<Env, BackupParams> {
	async run(event: Readonly<WorkflowEvent<BackupParams>>, step: WorkflowStep) {
		const { repoId, trigger, force } = event.payload;
		const env = this.env;

		const plan = await step.do("load", async () => beginRun(env, repoId, trigger, force, event.instanceId));
		if (!plan) return { skipped: true };

		const runner = () => runnerFor(env, repoId);
		const sourceToken = async (): Promise<string | null> => {
			const repo = await getRepo(env.DB, repoId);
			const account = repo && (await getAccount(env.DB, repo.account));
			const dep = await loadDeployment(env.DB);
			const token = dep && (await tokenFor(dep, account));
			if (!token) throw new NonRetryableError(`no GitHub credentials for ${plan.fullName}`);
			return token;
		};

		const detail: Record<string, unknown> = {};
		try {
			let git: GitResult | null = null;
			if (plan.gitCurrent) {
				detail.git = "unchanged";
			} else {
				// A repo too large for Artifacts has its history in the newest
				// bundle. Starting from it lets the container keep force-pushed
				// and deleted refs, exactly as it does for Artifacts-backed repos.
				const seedBundle = plan.bundled ? await step.do("git: find bundle", async () => latestBundle(env.BUCKET, repoId)) : null;
				git = await this.gitJob(step, runner, sourceToken, {
					label: "git",
					jobId: `${event.instanceId}-git`,
					sourcePath: plan.fullName,
					artifactsName: plan.artifactsName,
					description: `Backup of github.com/${plan.fullName}`,
					defaultBranch: plan.defaultBranch,
					pulls: true,
					optional: false,
					seedBundle,
					api: `https://api.github.com/repos/${plan.fullName}`,
					knownSizeBytes: plan.sizeBytes,
				});
				if (!git) throw new NonRetryableError("git sync returned no result");
				detail.git = git;
				const result = git;

				if (result.bundle) {
					const size = result.bundle.size;
					await step.do("bundle: upload", { timeout: "3 hours", retries: { limit: 2, delay: "1 minute" } }, async () => {
						await putRanged(env.BUCKET, bundleKey(repoId, plan.startedAt), size, async (start, end) => {
							const res = await runner().fetch("http://runner/bundle", { headers: { Range: `bytes=${start}-${end}` } });
							if (!res.ok || !res.body) throw new Error(`bundle download failed: ${res.status}`);
							return res.body;
						});
						// Each bundle now carries every kept snapshot from the one
						// before it, so older bundles can go.
						await pruneBundles(env.BUCKET, repoId);
					});
				}

				// The git data is safe at this point; say so before anything else can fail.
				await step.do("git: record", async () => recordGit(env, repoId, result));

				if (result.lfs.count > 0) {
					await step.do("lfs: manifest", async () => {
						const res = await runner().fetch("http://runner/lfs.json");
						if (!res.ok) throw new Error(`LFS manifest download failed: ${res.status}`);
						const found = await res.json<LfsObject[]>();
						// An incremental sync reports only new pointers; add them to the known ones.
						const known = result.lfs.incremental ? ((await (await env.BUCKET.get(lfsManifestKey(repoId)))?.json<LfsObject[]>()) ?? []) : [];
						const merge = (...lists: LfsObject[][]) => [...new Map(lists.flat().map((o) => [o.oid, o])).values()];
						const all = merge(known, found);
						// The pending list only ever grows here. Entries leave it once
						// their object is confirmed in R2, so a copy that fails today is
						// still owed tomorrow, even though no sync will find it again.
						const owed = (await (await env.BUCKET.get(lfsPendingKey(repoId)))?.json<LfsObject[]>()) ?? [];
						await env.BUCKET.put(lfsManifestKey(repoId), JSON.stringify(all));
						await env.BUCKET.put(lfsPendingKey(repoId), JSON.stringify(merge(owed, found)));
						await updateRepo(env.DB, repoId, { lfs_count: all.length, lfs_bytes: all.reduce((n, o) => n + o.size, 0) });
					});
				}
			}

			// The wiki is checked on every run: editing it does not count as a
			// push to the repository, so it cannot ride on the git step.
			if (plan.hasWiki) {
				const wiki = await this.gitJob(step, runner, sourceToken, {
					label: "wiki",
					jobId: `${event.instanceId}-wiki`,
					sourcePath: `${plan.fullName}.wiki`,
					artifactsName: `${plan.artifactsName}.wiki`,
					description: `Backup of the github.com/${plan.fullName} wiki`,
					defaultBranch: null,
					pulls: false,
					optional: true,
					seedBundle: null,
					api: null,
					knownSizeBytes: 0,
				});
				if (wiki?.oversize) throw new NonRetryableError(`the wiki is too large for Artifacts and was not backed up: ${wiki.oversize}`);
				if (wiki) detail.wiki = { refs: wiki.refs, sizeBytes: wiki.sizeBytes, newSnapshots: wiki.newSnapshots };
			}

			await step.do("runner: stop", async () => {
				await runner().destroy().catch(() => {});
			});

			// Copy whatever LFS objects are still owed, from this sync or an earlier one.
			if (plan.hasLfs || (git && git.lfs.count > 0)) {
				const owed = await step.do("lfs: owed", async () => ((await (await env.BUCKET.get(lfsPendingKey(repoId)))?.json<LfsObject[]>()) ?? []).length);
				let copied = 0;
				for (let offset = 0; offset < owed; offset += LFS_BATCH) {
					copied += await step.do(`lfs: copy ${offset}`, { timeout: "2 hours", retries: { limit: 3, delay: "1 minute", backoff: "exponential" } }, async () => {
						const pending = (await (await env.BUCKET.get(lfsPendingKey(repoId)))?.json<LfsObject[]>()) ?? [];
						const out = await copyLfsObjects(env.BUCKET, plan.fullName, await sourceToken(), pending.slice(offset, offset + LFS_BATCH));
						return out.copied;
					});
				}
				if (owed > 0) {
					// Keep only what is still not in R2; those are tried again next run.
					const remaining = await step.do("lfs: settle", { timeout: "30 minutes" }, async () => {
						const pending = (await (await env.BUCKET.get(lfsPendingKey(repoId)))?.json<LfsObject[]>()) ?? [];
						const left: LfsObject[] = [];
						for (const object of pending) if (!(await env.BUCKET.head(lfsKey(object.oid)))) left.push(object);
						await env.BUCKET.put(lfsPendingKey(repoId), JSON.stringify(left));
						return left.length;
					});
					detail.lfs = { owed, copied, stillMissing: remaining };
				}
			}

			let metaComplete = true;
			const stored: Record<string, number> = {};
			if (plan.metaUpgrade) {
				await step.do("meta: upgrade layout", async () => regroupFlatComments(env.BUCKET, plan.metaPrefix));
			}
			for (const resource of RESOURCES) {
				let url: string | null = null;
				let waits = 0;
				for (let page = 0; ; ) {
					const res: PageResult = await step.do(
						`meta: ${resource.name} ${page}${waits ? ` (attempt ${waits + 1})` : ""}`,
						{ timeout: "30 minutes", retries: { limit: 4, delay: "30 seconds", backoff: "exponential" } },
						async () => syncMetadataPage(env.BUCKET, await sourceToken(), plan.fullName, plan.metaPrefix, resource, url, plan.metaCursor, d1Indexer(env.DB, repoId)),
					);
					if (res.retryAt) {
						// Rate limited: wait for GitHub's reset and ask for the same page again.
						if (++waits > MAX_RATE_LIMIT_WAITS) throw new Error(`GitHub kept rate-limiting ${resource.name}; the next run continues from the same point`);
						await step.sleepUntil(`meta: ${resource.name} ${page} wait ${waits}`, new Date(res.retryAt));
						continue;
					}
					stored[resource.name] = (stored[resource.name] ?? 0) + res.stored;
					url = res.next;
					if (!url) break;
					if (++page >= MAX_META_PAGES) {
						metaComplete = false;
						break;
					}
				}
			}
			detail.metadata = stored;
			if (!metaComplete) detail.metadataIncomplete = `more than ${MAX_META_PAGES} pages of one kind; the rest is fetched on later runs`;

			await step.do("finish", async () => {
				// A push that arrived while this run was fetching is not in it. Go again.
				if (await finishRun(env, repoId, plan, detail, metaComplete)) {
					await env.BACKUP_WORKFLOW.create({ id: `repo-${repoId}-${Date.now()}`, params: { repoId, trigger: "push", force: true } satisfies BackupParams });
				}
			});
			return detail;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			if (message.includes(BUSY)) {
				// Leave the repo and its container to the sync that owns them.
				await step.do("record skip", async () => {
					await env.DB.prepare(`UPDATE runs SET status = 'skipped', finished_at = ?, detail = ? WHERE id = ?`)
						.bind(cursorNow(), JSON.stringify({ error: BUSY }), plan.runId)
						.run();
				});
				return { skipped: true };
			}
			await step.do("record failure", async () => {
				await failRun(env, repoId, plan.runId, detail, message);
				await runner().destroy().catch(() => {});
			});
			throw err;
		}
	}

	/** Runs one mirror job in the container and waits for it to finish. */
	private async gitJob(
		step: WorkflowStep,
		runner: () => DurableObjectStub<GitRunner>,
		sourceToken: () => Promise<string | null>,
		job: GitJob,
	): Promise<GitResult | null> {
		const env = this.env;
		const sourceUrl = `https://github.com/${job.sourcePath}.git`;

		const started = await step.do(`${job.label}: start`, { timeout: "2 hours", retries: { limit: 3, delay: "20 seconds", backoff: "exponential" } }, async () => {
			const token = await sourceToken();
			const authHeader = token ? gitBasicAuth(token) : undefined;
			if (job.optional) {
				const probe = await fetch(`${sourceUrl}/info/refs?service=git-upload-pack`, {
					headers: { "User-Agent": "git/2.47.0", ...(authHeader ? { Authorization: authHeader } : {}) },
				});
				if (!probe.ok) return false;
			}

			const { remote, token: targetToken } = await artifactsTarget(env, job.artifactsName, job.description, job.defaultBranch);

			if (job.seedBundle) {
				const bundle = await env.BUCKET.get(job.seedBundle);
				if (!bundle) throw new Error(`bundle ${job.seedBundle} is missing`);
				const seeded = await runner().fetch("http://runner/seed", { method: "POST", headers: { "x-job-id": job.jobId }, body: bundle.body });
				if (seeded.status === 409) throw new NonRetryableError(BUSY);
				if (!seeded.ok) throw new Error(`runner refused the bundle: ${seeded.status} ${await seeded.text()}`);
			}

			const res = await runner().fetch("http://runner/sync", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					id: job.jobId,
					source: { url: sourceUrl, authHeader, pulls: job.pulls, ...(job.api ? { api: job.api } : {}) },
					knownSizeBytes: job.knownSizeBytes,
					target: { url: remote, authHeader: `Bearer ${targetToken}` },
					limits: { maxBlobBytes: MAX_BLOB_BYTES, maxRepoBytes: MAX_REPO_BYTES },
					seeded: !!job.seedBundle,
				}),
			});
			if (res.status === 409) throw new NonRetryableError(BUSY);
			if (res.status !== 202) throw new Error(`runner refused the job: ${res.status} ${await res.text()}`);
			return true;
		});
		if (!started) return null;

		for (let i = 0; i < MAX_POLLS; i++) {
			await step.sleep(`${job.label}: wait ${i}`, `${pollSeconds(i)} seconds`);
			const status = await step.do(`${job.label}: poll ${i}`, { retries: { limit: 5, delay: "10 seconds" } }, async () => {
				const res = await runner().fetch("http://runner/status");
				if (!res.ok) throw new Error(`runner status failed: ${res.status}`);
				return res.json<RunnerStatus>();
			});
			if (status.state === "running" && status.id === job.jobId) continue;
			if (status.state === "done" && status.id === job.jobId && status.result) return status.result;
			if (status.state === "error" && status.id === job.jobId) {
				if (job.optional && status.error?.code === "SOURCE_NOT_FOUND") return null;
				throw new NonRetryableError(`${job.label}: ${status.error?.message ?? "sync failed"}`);
			}
			// The container restarted and forgot the job.
			throw new Error(`${job.label}: runner lost the job (state ${status.state})`);
		}
		throw new NonRetryableError(`${job.label}: timed out`);
	}
}
