// The bookkeeping around one sync of one repository: claiming it, handing
// out its place in Artifacts, and recording how it went. A sync is driven
// either by the BackupWorkflow in this Worker or by a feeder on a computer
// you own; both go through these functions, so the two cannot drift apart.

import { ensureSchema, getAccount, getRepo, isBackedUp, type Repo, updateRepo } from "./db.ts";
import { META_VERSION } from "./metadata.ts";
import { latestBundle, metaPrefix, pruneBundles } from "./storage.ts";

// Longer than the longest sync the workflow's poll loop allows, so a second
// sync cannot start while the first may still be using the container.
const RUNNING_GRACE_MS = 5 * 60 * 60 * 1000;
export const ARTIFACTS_TOKEN_TTL = 6 * 60 * 60;
/** Marks runs driven by a feeder, in repos.run_instance. */
export const FEEDER_INSTANCE = "feeder:";

// Artifacts limits: https://developers.cloudflare.com/artifacts/platform/limits/
// Repos beyond them are stored as git bundles in R2 instead.
export const MAX_BLOB_BYTES = 32 * 1024 ** 2;
export const MAX_REPO_BYTES = 1024 ** 3;

export interface GitResult {
	refs: { heads: number; tags: number; pulls: number; snapshots: number };
	updated: number;
	deleted: number;
	deleteFailures: number;
	newSnapshots: string[];
	sizeBytes: number;
	oversize: string | null;
	bundle: { size: number } | null;
	/** With `incremental`, only the pointers found in newly fetched objects. */
	lfs: { count: number; bytes: number; size: number; incremental?: boolean };
	/** "incremental" moved only new objects; "full" downloaded the backup first. */
	mode?: "incremental" | "full";
	transferredBytes?: number;
	/** Why an incremental sync was abandoned for a full one. */
	fallback?: string;
}

/** Everything a sync needs to know about its repository, fixed when it starts. */
export interface RunPlan {
	runId: number;
	startedAt: string;
	fullName: string;
	artifactsName: string;
	metaPrefix: string;
	defaultBranch: string | null;
	hasWiki: boolean;
	pushedAt: string | null;
	bundled: boolean;
	hasLfs: boolean;
	sizeBytes: number;
	metaCursor: string | null;
	previousCursor: string | null;
	metaUpgrade: boolean;
	gitCurrent: boolean;
}

/**
 * Artifacts names allow letters, digits, dots, underscores and hyphens. The
 * repo id is part of the name because `owner/repo` can be renamed and later
 * reused by a different repository, which must not share a backup.
 */
export function artifactsName(repo: Pick<Repo, "id" | "full_name">): string {
	const name = repo.full_name.replace("/", "--").replace(/[^A-Za-z0-9._-]/g, "-");
	const suffix = `-${repo.id}`;
	return name.slice(0, 50 - suffix.length) + suffix;
}

export const cursorNow = () => new Date().toISOString().slice(0, 19) + "Z";

/**
 * Claims a repository for one sync and opens its entry in the run log.
 * Returns null when there is nothing to do: the repo is unknown, switched
 * off, or another sync still owns it.
 *
 * `takeover` lets the caller claim a repo whose last sync never reported
 * back. Only a feeder uses it, and only for runs a feeder started: it runs
 * one sync at a time, so a feeder run still marked as running is one that
 * died.
 */
export async function beginRun(env: Env, repoId: number, trigger: string, force: boolean, instanceId: string, opts: { takeover?: boolean } = {}): Promise<RunPlan | null> {
	await ensureSchema(env.DB);
	const repo = await getRepo(env.DB, repoId);
	if (!repo) return null;
	const account = await getAccount(env.DB, repo.account);
	if (!force && !isBackedUp(repo, account ?? undefined)) return null;
	// Two syncs of one repo would fight over the same container. A retry
	// of this very step is recognised by its instance id and carries on.
	const mine = repo.run_instance === instanceId;
	const abandoned = !!opts.takeover && !!repo.run_instance?.startsWith(FEEDER_INSTANCE);
	if (!mine && !abandoned && repo.last_status === "running" && repo.last_run_at && Date.now() - Date.parse(repo.last_run_at) < RUNNING_GRACE_MS) return null;
	if (abandoned && repo.last_status === "running") {
		await env.DB.prepare(`UPDATE runs SET status = 'error', finished_at = ?, detail = ? WHERE repo_id = ? AND status = 'running'`)
			.bind(cursorNow(), JSON.stringify({ error: "the feeder stopped before this sync finished" }), repoId)
			.run();
	}

	const startedAt = mine && repo.last_run_at ? repo.last_run_at : cursorNow();
	const name = repo.artifacts_name ?? artifactsName(repo);
	const prefix = metaPrefix(repo);
	// Clearing `dirty` here means: every push up to now is covered by the
	// fetch this run is about to do. A push after this sets it again.
	await updateRepo(env.DB, repoId, { last_status: "running", last_run_at: startedAt, artifacts_name: name, meta_prefix: prefix, run_instance: instanceId, dirty: 0 });
	const existing = mine ? await env.DB.prepare(`SELECT id FROM runs WHERE repo_id = ? AND started_at = ? AND status = 'running'`).bind(repoId, startedAt).first<{ id: number }>() : null;
	const run =
		existing ??
		(await env.DB.prepare(`INSERT INTO runs (repo_id, trigger, started_at, status) VALUES (?, ?, ?, 'running') RETURNING id`).bind(repoId, trigger, startedAt).first<{ id: number }>());
	return {
		runId: run!.id,
		startedAt,
		fullName: repo.full_name,
		artifactsName: name,
		metaPrefix: prefix,
		defaultBranch: repo.default_branch,
		hasWiki: repo.has_wiki === 1,
		pushedAt: repo.pushed_at,
		bundled: repo.storage === "r2-bundle",
		hasLfs: repo.lfs_count > 0,
		sizeBytes: repo.size_bytes ?? 0,
		// An older metadata layout gets one full resync instead of an incremental one.
		metaCursor: repo.meta_version < META_VERSION ? null : repo.meta_cursor,
		previousCursor: repo.meta_cursor,
		metaUpgrade: repo.meta_version < META_VERSION && repo.meta_cursor !== null,
		gitCurrent: !force && repo.dirty === 0 && repo.storage !== null && repo.pushed_at === repo.synced_pushed_at,
	};
}

/** The backup's remote in Artifacts, created on first use, with a token that may push to it. */
export async function artifactsTarget(env: Env, name: string, description: string, defaultBranch: string | null): Promise<{ remote: string; token: string }> {
	let repo: ArtifactsRepo;
	try {
		repo = await env.ARTIFACTS.get(name);
	} catch {
		await env.ARTIFACTS.create(name, {
			description,
			...(defaultBranch ? { setDefaultBranch: defaultBranch } : {}),
		});
		repo = await env.ARTIFACTS.get(name);
	}
	try {
		const remote = (await repo.info()).remote;
		const token = (await repo.createToken("write", ARTIFACTS_TOKEN_TTL)).plaintext;
		return { remote, token };
	} finally {
		repo[Symbol.dispose]();
	}
}

/** The git data is safe at this point; say so before anything else can fail. */
export async function recordGit(env: Env, repoId: number, result: GitResult): Promise<void> {
	await updateRepo(env.DB, repoId, {
		storage: result.oversize ? "r2-bundle" : "artifacts",
		size_bytes: result.sizeBytes,
		ref_counts: JSON.stringify(result.refs),
		// A full sync saw every object, so its LFS count is the total.
		...(result.lfs.incremental ? {} : { lfs_count: result.lfs.count, lfs_bytes: result.lfs.bytes }),
	});
}

/** Each bundle carries every kept snapshot from the one before it, so older bundles can go. */
export const bundleKey = (repoId: number, startedAt: string) => `bundles/${repoId}/${startedAt.replace(/[-:]/g, "")}.bundle`;
export { latestBundle, pruneBundles };

/**
 * Closes a successful run. Returns true when a push arrived while it was
 * fetching, which that run cannot have seen: the caller should go again.
 */
export async function finishRun(
	env: Env,
	repoId: number,
	plan: Pick<RunPlan, "runId" | "startedAt" | "pushedAt" | "previousCursor">,
	detail: Record<string, unknown>,
	metaComplete: boolean,
): Promise<boolean> {
	const now = cursorNow();
	await updateRepo(env.DB, repoId, {
		last_status: "ok",
		last_error: null,
		last_success_at: now,
		synced_pushed_at: plan.pushedAt,
		// The cursor only moves when everything up to it was really fetched.
		meta_cursor: metaComplete ? plan.startedAt : plan.previousCursor,
		...(metaComplete ? { meta_version: META_VERSION } : {}),
		run_instance: null,
	});
	await env.DB.prepare(`UPDATE runs SET status = 'ok', finished_at = ?, detail = ? WHERE id = ?`).bind(now, JSON.stringify(detail), plan.runId).run();
	// Keep the run log bounded.
	await env.DB.prepare(`DELETE FROM runs WHERE repo_id = ? AND id NOT IN (SELECT id FROM runs WHERE repo_id = ? ORDER BY id DESC LIMIT 50)`).bind(repoId, repoId).run();
	return !!(await getRepo(env.DB, repoId))?.dirty;
}

export async function failRun(env: Env, repoId: number, runId: number, detail: Record<string, unknown>, message: string): Promise<void> {
	await updateRepo(env.DB, repoId, { last_status: "error", last_error: message.slice(0, 2000), run_instance: null });
	await env.DB.prepare(`UPDATE runs SET status = 'error', finished_at = ?, detail = ? WHERE id = ?`)
		.bind(cursorNow(), JSON.stringify({ ...detail, error: message.slice(0, 2000) }), runId)
		.run();
}
