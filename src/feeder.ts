// Feeder mode: a computer you own does the reading from GitHub and sends the
// results here. This Worker then stores no GitHub credential at all, which
// matters when the only sign-in at hand can do far more than read (a `gh`
// token that can write, delete, or reach an employer's organization).
//
// The feeder (`npm run cli -- feed`) runs the same sync code the container
// and the workflow run, pointed at the endpoints below. They are part of the
// password-protected API and do nothing this deployment's owner could not
// already do from the dashboard.

import { getRepo, isBackedUp, listRepos, type Repo, setConfig, updateRepo } from "./db.ts";
import { importListing, needsSync } from "./discovery.ts";
import type { Deployment, GhRepo } from "./github.ts";
import { d1Indexer, type IndexRow } from "./metadata.ts";
import { artifactsTarget, beginRun, failRun, FEEDER_INSTANCE, finishRun, type GitResult, MAX_BLOB_BYTES, MAX_REPO_BYTES, recordGit, type RunPlan } from "./runs.ts";
import { latestBundle, pruneBundles } from "./storage.ts";

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

/** The only places in the bucket a feeder may touch: the same ones a sync writes. */
const KEY = /^(?:meta|lfs|lfs-manifests|bundles)\/[^\0]{1,900}$/;

function bucketKey(url: URL): string | null {
	const key = url.searchParams.get("key") ?? "";
	return KEY.test(key) && !key.split("/").includes("..") ? key : null;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, max = 300): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
const id = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

/** Keeps only well-formed repositories, reduced to the fields this Worker stores. */
export function cleanListing(input: unknown): GhRepo[] | null {
	if (!Array.isArray(input)) return null;
	const out: GhRepo[] = [];
	for (const r of input) {
		if (!isRecord(r) || !isRecord(r.owner)) return null;
		const owner = r.owner;
		if (!id(r.id) || !text(r.full_name) || !id(owner.id) || !text(owner.login, 100)) return null;
		if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(r.full_name) || r.full_name.split("/")[0].toLowerCase() !== owner.login.toLowerCase()) return null;
		out.push({
			id: r.id,
			full_name: r.full_name,
			private: r.private === true,
			fork: r.fork === true,
			archived: r.archived === true,
			has_wiki: r.has_wiki === true,
			default_branch: text(r.default_branch) ? r.default_branch : "main",
			pushed_at: text(r.pushed_at, 40) ? r.pushed_at : null,
			owner: { id: owner.id, login: owner.login, type: owner.type === "Organization" ? "Organization" : "User" },
		});
	}
	return out;
}

/**
 * What the next feed should sync. Nothing else runs syncs in this mode, so a
 * repo still marked as running or queued is one whose sync never finished.
 */
export function feederDue(repos: Repo[], all = false): Repo[] {
	return repos.filter((r) => isBackedUp(r) && (all || r.last_status === "running" || r.last_status === "queued" || needsSync(r)));
}

/** Asks the feeder to fetch these repos again on its next run, whatever GitHub says changed. */
export async function requestFeed(db: D1Database, repoId?: number): Promise<void> {
	if (repoId === undefined) await db.prepare(`UPDATE repos SET dirty = 1 WHERE override = 1 AND gone_at IS NULL`).run();
	else await db.prepare(`UPDATE repos SET dirty = 1 WHERE id = ?`).bind(repoId).run();
}

export const FEED_HINT = "This backup is fed from your computer, so it happens on the next feed (run `npm run cli -- feed` to do it now).";

/** Connects this deployment to its owner without storing any GitHub credential. */
async function connect(env: Env, dep: Deployment | null, body: Record<string, unknown>): Promise<Response> {
	if (dep && !dep.feeder) return json({ error: `already connected as ${dep.owner} with ${dep.app ? "a GitHub App" : "a stored token"}; a feeder is not needed` }, 409);
	if (!text(body.login, 100) || !id(body.id)) return json({ error: "login and id are required" }, 400);
	if (dep && (dep.ownerId ? dep.ownerId !== body.id : dep.owner.toLowerCase() !== body.login.toLowerCase())) {
		return json({ error: `this deployment belongs to ${dep.owner}, but the feeder is signed in as ${body.login}` }, 409);
	}
	await setConfig(env.DB, { feeder: "1", owner: body.login, owner_id: String(body.id) });
	return json({ owner: body.login });
}

async function bucket(request: Request, env: Env, url: URL, sub: string): Promise<Response> {
	const key = bucketKey(url);
	if (!key) return json({ error: "that key is outside what a feeder may store" }, 400);
	const method = request.method;

	if (sub === "") {
		if (method === "GET" && url.searchParams.has("head")) {
			const head = await env.BUCKET.head(key);
			return json(head ? { size: head.size } : null);
		}
		if (method === "GET") {
			const object = await env.BUCKET.get(key);
			if (!object) return json({ error: "not in this backup" }, 404);
			return new Response(object.body, { headers: { "content-type": "application/octet-stream", "content-length": String(object.size), "cache-control": "no-store" } });
		}
		if (method === "PUT") {
			if (!request.body || !request.headers.get("content-length")) return json({ error: "a body with a Content-Length is required" }, 411);
			const stored = await env.BUCKET.put(key, request.body);
			return json({ size: stored?.size ?? null });
		}
		return json({ error: "not found" }, 404);
	}

	// Files too large for one request arrive in parts.
	const uploadId = url.searchParams.get("uploadId") ?? "";
	if (sub === "/multipart" && method === "POST") return json({ uploadId: (await env.BUCKET.createMultipartUpload(key)).uploadId });
	if (!uploadId) return json({ error: "uploadId is required" }, 400);
	const upload = env.BUCKET.resumeMultipartUpload(key, uploadId);
	if (sub === "/multipart" && method === "PUT") {
		const part = Number(url.searchParams.get("part"));
		if (!Number.isInteger(part) || part < 1 || part > 10000) return json({ error: "part must be between 1 and 10000" }, 400);
		if (!request.body || !request.headers.get("content-length")) return json({ error: "a body with a Content-Length is required" }, 411);
		return json(await upload.uploadPart(part, request.body));
	}
	if (sub === "/multipart" && method === "DELETE") {
		await upload.abort();
		return json({ ok: true });
	}
	if (sub === "/multipart/complete" && method === "POST") {
		const body = (await request.json().catch(() => ({}))) as { parts?: R2UploadedPart[] };
		if (!Array.isArray(body.parts) || !body.parts.every((p) => isRecord(p) && Number.isInteger(p.partNumber) && typeof p.etag === "string")) return json({ error: "parts are required" }, 400);
		const stored = await upload.complete(body.parts.map((p) => ({ partNumber: p.partNumber, etag: p.etag })));
		return json({ size: stored.size });
	}
	return json({ error: "not found" }, 404);
}

/** Routes under /api/feeder. The caller has already proved it holds the password. */
export async function handleFeeder(request: Request, env: Env, url: URL, dep: Deployment | null, path: string): Promise<Response> {
	const post = request.method === "POST";

	if (path === "/connect" && post) return connect(env, dep, (await request.json().catch(() => ({}))) as Record<string, unknown>);
	if (!dep?.feeder) {
		return json({ error: dep ? `this deployment reads GitHub itself (${dep.app ? "GitHub App" : "stored token"}); it does not take a feeder` : "no feeder is connected yet" }, 409);
	}

	if (path === "/r2" || path.startsWith("/r2/")) return bucket(request, env, url, path.slice("/r2".length));
	if (!post) return json({ error: "not found" }, 404);
	const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;

	if (path === "/repos") {
		const repos = cleanListing(body.repos);
		const complete = Array.isArray(body.complete) && body.complete.every((login) => text(login, 100)) ? (body.complete as string[]) : null;
		if (!repos || !complete) return json({ error: "repos and complete are required, each repo with id, full_name and owner" }, 400);
		const found = await importListing(env.DB, dep, repos, complete);
		if (found.skipped) return json({ error: "another listing is being recorded; try again in a moment" }, 409);
		const all = await listRepos(env.DB);
		const due = feederDue(all, body.all === true);
		// Not due by anything GitHub's listing says. The feeder still compares
		// each one's refs with `source_refs`, which the listing cannot show.
		const taken = new Set(due.map((r) => r.id));
		return json({ ...found, due, watch: all.filter((r) => isBackedUp(r) && !taken.has(r.id)) });
	}

	const match = /^\/repos\/(\d+)\/(start|target|git|lfs|meta-index|finish)$/.exec(path);
	if (!match) return json({ error: "not found" }, 404);
	const repoId = Number(match[1]);
	const action = match[2];
	const repo = await getRepo(env.DB, repoId);
	if (!repo) return json({ error: "no such repository" }, 404);

	if (action === "start") {
		if (!text(body.instance, 80)) return json({ error: "instance is required" }, 400);
		const plan = await beginRun(env, repoId, text(body.trigger, 40) ? body.trigger : "feed", body.force === true, FEEDER_INSTANCE + body.instance, { takeover: true });
		return json({ plan, limits: { maxBlobBytes: MAX_BLOB_BYTES, maxRepoBytes: MAX_REPO_BYTES } });
	}

	// Everything below belongs to a run this feeder has open.
	if (repo.last_status !== "running" || !repo.run_instance?.startsWith(FEEDER_INSTANCE)) return json({ error: "this repository has no feeder sync in progress" }, 409);

	if (action === "target") {
		const wiki = body.kind === "wiki";
		const name = `${repo.artifacts_name}${wiki ? ".wiki" : ""}`;
		const description = wiki ? `Backup of the github.com/${repo.full_name} wiki` : `Backup of github.com/${repo.full_name}`;
		const target = await artifactsTarget(env, name, description, wiki ? null : repo.default_branch);
		// A repo too large for Artifacts has its history in the newest bundle.
		const seedBundle = !wiki && repo.storage === "r2-bundle" ? await latestBundle(env.BUCKET, repoId) : null;
		return json({ ...target, seedBundle });
	}

	if (action === "git") {
		const result = body.result as GitResult | undefined;
		if (!isRecord(result) || !isRecord(result.refs) || !isRecord(result.lfs) || !Number.isFinite(result.sizeBytes)) return json({ error: "result is required" }, 400);
		// The bundle, if there is one, was uploaded before this call.
		if (result.oversize) await pruneBundles(env.BUCKET, repoId);
		await recordGit(env, repoId, result);
		return json({ ok: true });
	}

	if (action === "lfs") {
		if (!Number.isSafeInteger(body.count) || !Number.isSafeInteger(body.bytes)) return json({ error: "count and bytes are required" }, 400);
		await updateRepo(env.DB, repoId, { lfs_count: body.count as number, lfs_bytes: body.bytes as number });
		return json({ ok: true });
	}

	if (action === "meta-index") {
		if (!Array.isArray(body.rows)) return json({ error: "rows are required" }, 400);
		await d1Indexer(env.DB, repoId)(body.rows as IndexRow[]);
		return json({ ok: true });
	}

	// finish
	const plan = body.plan as Pick<RunPlan, "runId" | "startedAt" | "pushedAt" | "previousCursor"> | undefined;
	if (!isRecord(plan) || !id(plan.runId) || !text(plan.startedAt, 40)) return json({ error: "plan is required" }, 400);
	const run = await env.DB.prepare(`SELECT id FROM runs WHERE id = ? AND repo_id = ? AND status = 'running'`).bind(plan.runId, repoId).first();
	if (!run) return json({ error: "that run is not open" }, 409);
	const detail = isRecord(body.detail) ? body.detail : {};
	if (text(body.error, 4000)) {
		await failRun(env, repoId, plan.runId, detail, body.error);
		return json({ ok: true });
	}
	const again = await finishRun(
		env,
		repoId,
		{ runId: plan.runId, startedAt: plan.startedAt, pushedAt: text(plan.pushedAt, 40) ? plan.pushedAt : null, previousCursor: text(plan.previousCursor, 40) ? plan.previousCursor : null },
		detail,
		body.metaComplete !== false,
	);
	if (text(body.sourceRefs, 80)) await updateRepo(env.DB, repoId, { source_refs: body.sourceRefs });
	return json({ ok: true, again });
}
