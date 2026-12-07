// The feeder: syncs GitHub into a gh-backup deployment from this computer.
//
//   npm run cli -- feed            sync whatever changed since the last feed
//   npm run cli -- feed <repo>     sync one repository now
//   npm run cli -- feed --all      look at every repository, changed or not
//   npm run cli -- feed --force    fetch git again even where GitHub reports no push
//   npm run cli -- verify [repo]   compare every ref in the backup with GitHub
//   npm run cli -- verify --deep   also restore each backup and have git check it
//
// Normally the Worker reads GitHub itself, which needs a credential stored
// in it: a GitHub App's key, or a token. When the only sign-in at hand is
// one that should not leave this machine (a `gh` token that can write,
// delete, or reach an employer's organization), the feeder does the reading
// here instead. The token is used from memory, talks only to GitHub, and is
// never sent to the deployment.
//
// The work itself is not reimplemented: git goes through container/sync.mjs
// and issues, pull requests, releases and LFS through src/metadata.ts and
// src/storage.ts, exactly as in the Worker. Only where the results are
// written differs, and that is the small adapter below.

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, openAsBlob, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { syncRepo } from "../container/sync.mjs";

// The shared modules are written for the Workers runtime, where this exists.
// Here a stream's length is settled by writing it to a file first.
globalThis.FixedLengthStream ??= class FixedLengthStream extends TransformStream {
	constructor() {
		super();
	}
};
const { RESOURCES, syncMetadataPage } = await import("../src/metadata.ts");
const { copyLfsObjects, lfsKey, lfsManifestKey, lfsPendingKey } = await import("../src/storage.ts");
const { gh, ghAll, gitBasicAuth } = await import("../src/github.ts");

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LOCK_DIR = join(ROOT, ".feed.lock");

/** Larger uploads than this go in parts; a single request to a Worker is capped at 100 MB. */
const PART_BYTES = 48 * 1024 ** 2;
const LFS_BATCH = 20;
const MAX_META_PAGES = 2000;
/** A rate limit that clears sooner than this is waited out; a longer one is left for the next feed. */
const MAX_RATE_LIMIT_WAIT_MS = 10 * 60 * 1000;

export class FeedError extends Error {}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- talking to the deployment ---

/**
 * Client for the deployment's API. A feed makes many requests at once, so it
 * trades the password for a short-lived session first: the password itself
 * is rate limited per address, and simultaneous requests would trip that.
 */
export class Deployment {
	constructor(url, password, fetchImpl = fetch) {
		this.url = url.replace(/\/+$/, "");
		this.password = password;
		this.fetch = fetchImpl;
		this.session = null;
	}

	async #bearer(fresh = false) {
		if (fresh) this.session = null;
		this.session ??= (async () => {
			const res = await this.fetch(`${this.url}/api/session`, { method: "POST", headers: { Authorization: `Bearer ${this.password}` } });
			const data = await res.json().catch(() => ({}));
			if (!res.ok || !data.token) throw new FeedError(`the deployment refused the password: ${data.error ?? `HTTP ${res.status}`}`);
			return data.token;
		})();
		try {
			return await this.session;
		} catch (err) {
			this.session = null;
			throw err;
		}
	}

	/**
	 * One request, retried when the network or the Worker hiccups. `body`
	 * must be something that can be sent again: a string, a Buffer or a Blob.
	 */
	async request(method, path, { body, headers = {}, query } = {}) {
		const target = new URL(`${this.url}/api${path}`);
		for (const [k, v] of Object.entries(query ?? {})) target.searchParams.set(k, String(v));
		let renewed = false;
		for (let attempt = 0; ; attempt++) {
			let res;
			try {
				res = await this.fetch(target, { method, headers: { Authorization: `Bearer ${await this.#bearer()}`, ...headers }, body });
			} catch (err) {
				if (err instanceof FeedError || attempt >= 4) throw err instanceof FeedError ? err : new FeedError(`could not reach the deployment: ${err.cause?.message ?? err.message}`);
				await sleep(500 * 2 ** attempt);
				continue;
			}
			if (res.status === 401 && !renewed) {
				// The session ran out in the middle of a long feed.
				renewed = true;
				await res.body?.cancel();
				await this.#bearer(true);
				continue;
			}
			if (res.status >= 500 && attempt < 4) {
				await res.body?.cancel();
				await sleep(500 * 2 ** attempt);
				continue;
			}
			return res;
		}
	}

	async json(method, path, body, query) {
		const res = await this.request(method, path, {
			body: body === undefined ? undefined : JSON.stringify(body),
			headers: body === undefined ? {} : { "content-type": "application/json" },
			query,
		});
		const data = await res.json().catch(() => ({ error: `unexpected response (HTTP ${res.status})` }));
		if (!res.ok) throw Object.assign(new FeedError(data?.error ?? `request failed (HTTP ${res.status})`), { status: res.status });
		return data;
	}

	get = (path, query) => this.json("GET", path, undefined, query);
	post = (path, body = {}) => this.json("POST", path, body);
}

/**
 * The deployment's R2 bucket, as far as the shared sync code uses one:
 * head, get and put. Everything is written through the feeder endpoints.
 */
export class RemoteBucket {
	constructor(deployment, scratch, partBytes = PART_BYTES) {
		this.deployment = deployment;
		this.scratch = scratch;
		this.partBytes = partBytes;
		this.n = 0;
	}

	async head(key) {
		return this.deployment.get("/feeder/r2", { key, head: 1 });
	}

	async get(key) {
		const res = await this.deployment.request("GET", "/feeder/r2", { query: { key } });
		if (res.status === 404) {
			await res.body?.cancel();
			return null;
		}
		if (!res.ok) throw new FeedError(`reading ${key} failed: HTTP ${res.status}`);
		return res;
	}

	async put(key, value) {
		if (value instanceof ReadableStream) {
			// Its length is not known until it has all arrived.
			mkdirSync(this.scratch, { recursive: true });
			const file = join(this.scratch, `upload-${process.pid}-${this.n++}`);
			try {
				await pipeline(Readable.fromWeb(value), createWriteStream(file));
				return await this.putFile(key, file);
			} finally {
				rmSync(file, { force: true });
			}
		}
		return this.#send("PUT", "/feeder/r2", { key }, typeof value === "string" ? Buffer.from(value) : value);
	}

	/** Uploads a file of any size, in parts when it is too large for one request. */
	async putFile(key, file) {
		const blob = await openAsBlob(file);
		if (blob.size <= this.partBytes) return this.#send("PUT", "/feeder/r2", { key }, blob);
		const { uploadId } = await this.#send("POST", "/feeder/r2/multipart", { key });
		try {
			const parts = [];
			for (let start = 0, n = 1; start < blob.size; start += this.partBytes, n++) {
				parts.push(await this.#send("PUT", "/feeder/r2/multipart", { key, uploadId, part: n }, blob.slice(start, start + this.partBytes)));
			}
			return await this.#send("POST", "/feeder/r2/multipart/complete", { key, uploadId }, Buffer.from(JSON.stringify({ parts })));
		} catch (err) {
			await this.deployment.request("DELETE", "/feeder/r2/multipart", { query: { key, uploadId } }).catch(() => {});
			throw err;
		}
	}

	async #send(method, path, query, body) {
		const res = await this.deployment.request(method, path, { query, body, headers: body ? { "content-type": "application/octet-stream" } : {} });
		const data = await res.json().catch(() => null);
		if (!res.ok) throw new FeedError(`storing ${query.key} failed: ${data?.error ?? `HTTP ${res.status}`}`);
		return data;
	}
}

// --- reading GitHub ---

function run(cmd, args, env) {
	return new Promise((resolve) => {
		const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], env: env ?? process.env });
		let out = "";
		let err = "";
		child.stdout.on("data", (d) => (out += d));
		child.stderr.on("data", (d) => (err += d));
		child.on("error", () => resolve({ code: 127, out, err }));
		child.on("close", (code) => resolve({ code: code ?? 1, out, err }));
	});
}

/** The token this computer already has for GitHub. It stays in this process. */
export async function githubToken() {
	if (process.env.GH_BACKUP_GITHUB_TOKEN) return process.env.GH_BACKUP_GITHUB_TOKEN;
	const res = await run("gh", ["auth", "token"]);
	const token = res.out.trim();
	if (res.code !== 0 || !token) throw new FeedError("The GitHub CLI is not signed in. Run `gh auth login`, or set GH_BACKUP_GITHUB_TOKEN.");
	return token;
}

const LISTING_FIELDS = ["id", "full_name", "private", "fork", "archived", "has_wiki", "default_branch", "pushed_at"];

/** Only what the deployment stores about a repository; the rest of GitHub's answer stays here. */
export const slim = (r) => ({ ...Object.fromEntries(LISTING_FIELDS.map((f) => [f, r[f]])), owner: { id: r.owner.id, login: r.owner.login, type: r.owner.type } });

/**
 * Everything the signed-in user owns, plus the organizations named in
 * `orgs`. Organizations are never taken from the user's memberships: being
 * a member of one, an employer's say, is not a reason to list it here.
 */
export async function listRepositories(token, orgs = []) {
	const me = await gh(token, "/user");
	const repos = (await ghAll(token, "/user/repos?per_page=100&affiliation=owner")).filter((r) => r.owner.id === me.id);
	const complete = [me.login];
	for (const org of orgs) {
		repos.push(...(await ghAll(token, `/orgs/${encodeURIComponent(org)}/repos?per_page=100&type=all`)));
		complete.push(org);
	}
	return { me, repos: repos.map(slim), complete };
}

/** Refs as `git ls-remote` reports them, with the credential kept out of argv. */
async function lsRemote(url, authHeader, patterns = []) {
	const env = {
		...process.env,
		GIT_TERMINAL_PROMPT: "0",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		...(authHeader ? { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: `Authorization: ${authHeader}` } : {}),
	};
	const res = await run("git", ["ls-remote", url, ...patterns], env);
	if (res.code !== 0) throw new FeedError(res.err.trim().split("\n").pop() || `git ls-remote exited ${res.code}`);
	const refs = new Map();
	for (const line of res.out.split("\n")) {
		const [sha, ref] = line.split("\t");
		if (sha && ref && ref.startsWith("refs/") && !ref.endsWith("^{}")) refs.set(ref, sha);
	}
	return refs;
}

/** The refs a backup follows: branches, tags and pull request heads. */
const LIVE = ["refs/heads/*", "refs/tags/*", "refs/pull/*/head"];

/** One short value that changes whenever any branch, tag or pull request head does. */
export function refsFingerprint(refs) {
	const hash = createHash("sha256");
	for (const ref of [...refs.keys()].sort()) hash.update(`${ref} ${refs.get(ref)}\n`);
	return hash.digest("hex");
}

/** The fingerprint of what GitHub holds for a repository right now. */
const sourceFingerprint = async (ctx, fullName) => refsFingerprint(await lsRemote(`${ctx.githubUrl ?? "https://github.com"}/${fullName}.git`, ctx.token ? gitBasicAuth(ctx.token) : undefined, LIVE));

/**
 * The repositories whose refs changed although GitHub's listing gave no sign
 * of it. `pushed_at` does not move when a pull request is opened from a
 * branch that is already there, yet the pull request adds a ref of its own.
 */
export async function changedQuietly(ctx, repos, limit = 8) {
	const changed = [];
	await pool(repos, limit, async (repo) => {
		// One that cannot be read right now is simply looked at again next time.
		const now = await sourceFingerprint(ctx, repo.full_name).catch(() => null);
		if (now && now !== repo.source_refs) changed.push(repo);
	});
	return changed;
}

// --- one repository ---

/** A sync result without its local file paths, as the Worker records it. */
const publicResult = (r) => ({ ...r, bundle: r.bundle && { size: r.bundle.size }, lfs: { count: r.lfs.count, bytes: r.lfs.bytes, size: r.lfs.size, incremental: !!r.lfs.incremental } });

const bundleKey = (repoId, startedAt) => `bundles/${repoId}/${startedAt.replace(/[-:]/g, "")}.bundle`;
const mergeLfs = (...lists) => [...new Map(lists.flat().map((o) => [o.oid, o])).values()];
const readJson = async (bucket, key) => (await (await bucket.get(key))?.json()) ?? [];

async function pool(items, limit, fn) {
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, async () => {
			while (next < items.length) await fn(items[next++]);
		}),
	);
}

/**
 * Syncs one repository: git, wiki, LFS, then issues, pull requests and
 * releases. Mirrors BackupWorkflow.run step for step.
 * @returns {Promise<{ skipped?: true, error?: string, detail?: object }>}
 */
export async function feedRepo(ctx, repo, { force = false, trigger = "feed" } = {}) {
	const { deployment, token, instance } = ctx;
	const { plan, limits } = await deployment.post(`/feeder/repos/${repo.id}/start`, { instance, trigger, force });
	if (!plan) return { skipped: true };

	const workdir = mkdtempSync(join(ctx.tmp ?? tmpdir(), "gh-backup-feed-"));
	const bucket = new RemoteBucket(deployment, join(workdir, "uploads"));
	const detail = {};

	const gitJob = async ({ kind, sourcePath, pulls, optional, api, knownSizeBytes }) => {
		const sourceUrl = `${ctx.githubUrl ?? "https://github.com"}/${sourcePath}.git`;
		const authHeader = token ? gitBasicAuth(token) : undefined;
		if (optional) {
			// Most repositories have the wiki switched on and no wiki in it.
			const probe = await fetch(`${sourceUrl}/info/refs?service=git-upload-pack`, { headers: { "User-Agent": "git/2.47.0", ...(authHeader ? { Authorization: authHeader } : {}) } }).catch(() => null);
			await probe?.body?.cancel();
			if (!probe?.ok) return null;
		}
		const target = await deployment.post(`/feeder/repos/${repo.id}/target`, { kind });
		const dir = join(workdir, kind);
		let seedBundle;
		if (target.seedBundle) {
			// The existing backup of a repo too large for Artifacts, as a bundle.
			const stored = await bucket.get(target.seedBundle);
			if (!stored) throw new FeedError(`bundle ${target.seedBundle} is missing`);
			seedBundle = join(workdir, `${kind}.seed.bundle`);
			await pipeline(Readable.fromWeb(stored.body), createWriteStream(seedBundle));
		}
		try {
			return await syncRepo(
				{
					source: { url: sourceUrl, authHeader, pulls, ...(api ? { api } : {}) },
					knownSizeBytes,
					target: { url: target.remote, authHeader: target.token ? `Bearer ${target.token}` : undefined },
					limits: ctx.limits ?? limits,
				},
				{ workdir: dir, seedBundle },
			);
		} catch (err) {
			if (optional && err.code === "SOURCE_NOT_FOUND") return null;
			throw err;
		}
	};

	try {
		// Taken before the fetch: a push that lands during it then shows up as
		// a difference on the next feed, never as a change that was missed.
		const sourceRefs = await sourceFingerprint(ctx, plan.fullName).catch(() => null);
		let git = null;
		if (plan.gitCurrent) {
			detail.git = "unchanged";
		} else {
			git = await gitJob({ kind: "git", sourcePath: plan.fullName, pulls: true, optional: false, api: `${ctx.githubApi ?? "https://api.github.com"}/repos/${plan.fullName}`, knownSizeBytes: plan.sizeBytes });
			detail.git = publicResult(git);
			if (git.bundle) await bucket.putFile(bundleKey(repo.id, plan.startedAt), git.bundle.path);
			// The git data is safe at this point; say so before anything else can fail.
			await deployment.post(`/feeder/repos/${repo.id}/git`, { result: detail.git });

			if (git.lfs.count > 0) {
				const found = JSON.parse(await readFile(git.lfs.path, "utf8"));
				// An incremental sync reports only new pointers; add them to the known ones.
				const known = git.lfs.incremental ? await readJson(bucket, lfsManifestKey(repo.id)) : [];
				const all = mergeLfs(known, found);
				// The pending list only ever grows here; entries leave it once
				// their object is confirmed stored.
				const owed = await readJson(bucket, lfsPendingKey(repo.id));
				await bucket.put(lfsManifestKey(repo.id), JSON.stringify(all));
				await bucket.put(lfsPendingKey(repo.id), JSON.stringify(mergeLfs(owed, found)));
				await deployment.post(`/feeder/repos/${repo.id}/lfs`, { count: all.length, bytes: all.reduce((n, o) => n + o.size, 0) });
			}
		}

		// The wiki is checked on every run: editing it is not a push to the repository.
		if (plan.hasWiki) {
			const wiki = await gitJob({ kind: "wiki", sourcePath: `${plan.fullName}.wiki`, pulls: false, optional: true, api: null, knownSizeBytes: 0 });
			if (wiki?.oversize) throw new FeedError(`the wiki is too large for Artifacts and was not backed up: ${wiki.oversize}`);
			if (wiki) detail.wiki = { refs: wiki.refs, sizeBytes: wiki.sizeBytes, newSnapshots: wiki.newSnapshots };
		}

		// Copy whatever LFS objects are still owed, from this sync or an earlier one.
		if (plan.hasLfs || (git && git.lfs.count > 0)) {
			const pending = await readJson(bucket, lfsPendingKey(repo.id));
			let copied = 0;
			for (let offset = 0; offset < pending.length; offset += LFS_BATCH) {
				copied += (await copyLfsObjects(bucket, plan.fullName, token, pending.slice(offset, offset + LFS_BATCH))).copied;
			}
			if (pending.length > 0) {
				const left = [];
				for (const object of pending) if (!(await bucket.head(lfsKey(object.oid)))) left.push(object);
				await bucket.put(lfsPendingKey(repo.id), JSON.stringify(left));
				detail.lfs = { owed: pending.length, copied, stillMissing: left.length };
			}
		}

		if (plan.metaUpgrade) throw new FeedError("this backup's metadata uses an older layout that only the Worker can upgrade; sync it once with a GitHub App or token");
		let metaComplete = true;
		const stored = {};
		const index = (rows) => deployment.post(`/feeder/repos/${repo.id}/meta-index`, { rows });
		for (const resource of RESOURCES) {
			let url = null;
			for (let page = 0; ; ) {
				const res = await syncMetadataPage(bucket, token, plan.fullName, plan.metaPrefix, resource, url, plan.metaCursor, index);
				if (res.retryAt) {
					const wait = res.retryAt - Date.now();
					if (wait > MAX_RATE_LIMIT_WAIT_MS) throw new FeedError(`GitHub is rate-limiting ${resource.name}; the next feed continues from the same point`);
					await sleep(Math.max(wait, 1000));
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

		// Only a run that really fetched git may say which refs it covers.
		const done = await deployment.post(`/feeder/repos/${repo.id}/finish`, { plan, detail, metaComplete, ...(sourceRefs && git ? { sourceRefs } : {}) });
		return { detail, again: !!done.again };
	} catch (err) {
		const message = String(err?.message ?? err);
		// The run must not stay open: an open run blocks the next one.
		await deployment.post(`/feeder/repos/${repo.id}/finish`, { plan, detail, error: message }).catch(() => {});
		return { error: message, detail };
	} finally {
		rmSync(workdir, { recursive: true, force: true });
	}
}

// --- one feeder at a time ---

const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return err.code === "EPERM";
	}
};

/**
 * Two feeders would take each other's repositories for abandoned runs. The
 * lock is a directory, because creating one is atomic, holding the owner's pid.
 */
export async function acquireLock(dir = LOCK_DIR, waitMs = 0) {
	const deadline = Date.now() + waitMs;
	for (;;) {
		try {
			mkdirSync(dir);
			writeFileSync(join(dir, "pid"), String(process.pid));
			return () => rmSync(dir, { recursive: true, force: true });
		} catch (err) {
			if (err.code !== "EEXIST") throw err;
			let pid = NaN;
			try {
				pid = Number(readFileSync(join(dir, "pid"), "utf8"));
			} catch {
				// Just created by another feeder, or left empty by one that died.
			}
			const age = Date.now() - (existsSync(dir) ? statSync(dir).mtimeMs : Date.now());
			if ((Number.isInteger(pid) && !alive(pid)) || (Number.isNaN(pid) && age > 60_000)) {
				rmSync(dir, { recursive: true, force: true });
				continue;
			}
			if (Date.now() >= deadline) return null;
			await sleep(2000);
		}
	}
}

// --- commands ---

const flag = (args, name) => args.includes(`--${name}`);
const option = (args, name) => {
	const i = args.indexOf(`--${name}`);
	return i >= 0 ? args[i + 1] : args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
};
const mb = (n) => (n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

function describe(detail) {
	const parts = [];
	const git = detail.git;
	if (git === "unchanged") parts.push("no new commits");
	else if (git) {
		parts.push(`${git.updated} ref(s) updated${git.deleted ? `, ${git.deleted} deleted` : ""}`);
		if (git.newSnapshots?.length) parts.push(`${git.newSnapshots.length} snapshot(s) of rewritten or deleted history kept`);
		if (git.oversize) parts.push("stored as a bundle");
		if (git.mode !== "incremental") parts.push(`full sync, ${mb(git.sizeBytes)}`);
		else if (git.transferredBytes) parts.push(`fetched ${mb(git.transferredBytes)}`);
	}
	if (detail.wiki) parts.push("wiki");
	if (detail.lfs) parts.push(`${detail.lfs.copied} LFS object(s)`);
	const meta = Object.values(detail.metadata ?? {}).reduce((n, v) => n + v, 0);
	if (meta) parts.push(`${meta} issue, pull request or release item(s)`);
	return parts.join(" · ");
}

function orgsFor(state, args) {
	const named = option(args, "orgs") ?? process.env.GH_BACKUP_ORGS;
	const list = named !== undefined ? named.split(",") : (state.orgs ?? []);
	return [...new Set(list.map((o) => o.trim()).filter(Boolean))];
}

const matches = (repo, term) => {
	const t = term.toLowerCase();
	const full = repo.full_name.toLowerCase();
	return full === t || full.split("/")[1] === t;
};

/**
 * `feed`: list GitHub, tell the deployment, sync what is due.
 * @param ui {{ say: Function, ok: Function, warn: Function, dim: Function, bold: Function }}
 */
export async function feed(ui, state, args = []) {
	const { say, ok, warn, dim } = ui;
	const quiet = flag(args, "quiet");
	const term = args.find((a) => !a.startsWith("--") && a !== option(args, "orgs") && a !== option(args, "concurrency") && a !== option(args, "wait"));
	const note = (text) => quiet || say(text);

	// Git runs with this machine's settings switched off: a credential helper,
	// a URL rewrite or a pack limit in ~/.gitconfig must not change what a
	// backup contains or where a token goes.
	process.env.GIT_CONFIG_GLOBAL = "/dev/null";
	process.env.GIT_CONFIG_NOSYSTEM = "1";

	const release = await acquireLock(LOCK_DIR, Number(option(args, "wait") ?? 1200) * 1000);
	if (!release) throw new FeedError("Another feed is still running. Try again when it has finished.");
	const onSignal = () => {
		release();
		process.exit(130);
	};
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);

	try {
		const deployment = new Deployment(state.url, state.password);
		const token = await githubToken();
		const status = await deployment.get("/status");
		if (status.configured && status.mode !== "feeder") {
			throw new FeedError(`This deployment already reads GitHub itself (${status.mode === "app" ? "GitHub App" : "stored token"}). Use: npm run cli -- sync`);
		}

		const orgs = orgsFor(state, args);
		const { me, repos, complete } = await listRepositories(token, orgs);
		if (!status.configured) {
			await deployment.post("/feeder/connect", { login: me.login, id: me.id });
			ok(`Connected as ${me.login}. This computer feeds the backup; no GitHub credential is stored in it.`);
		}
		const listing = await deployment.post("/feeder/repos", { repos, complete, all: flag(args, "all") });
		note(dim(`${listing.repos} repositories on GitHub across ${listing.accounts} account(s)`));

		const ctx = { deployment, token, instance: randomUUID() };
		let due = listing.due;
		let force = flag(args, "force");
		// Fetched whatever the listing says, because their refs say otherwise.
		const forced = new Set();
		if (!term) {
			for (const repo of await changedQuietly(ctx, listing.watch ?? [])) {
				due.push(repo);
				forced.add(repo.id);
			}
		}
		if (term) {
			const all = (await deployment.get("/status")).repos;
			const wanted = all.filter((r) => matches(r, term));
			if (!wanted.length) throw new FeedError(`No repository named "${term}" is known to the backup.`);
			const off = wanted.filter((r) => !r.backed_up);
			for (const r of off) warn(`${r.full_name} is switched off in the backup; switch it on with: npm run cli -- accounts`);
			due = wanted.filter((r) => r.backed_up);
			if (!due.length) throw new FeedError("Nothing to sync.");
			// Asked for by name: fetch it even if GitHub's listing has not caught up with a push.
			force = true;
		}
		if (!due.length) {
			note(dim("Everything is up to date."));
			return { synced: 0, failed: 0, skipped: 0 };
		}

		const tally = { synced: 0, failed: 0, skipped: 0 };
		const failures = [];
		const trigger = term ? "manual" : "feed";
		await pool(due, Math.max(1, Math.min(8, Number(option(args, "concurrency") ?? 3))), async (repo) => {
			let result = await feedRepo(ctx, repo, { force: force || forced.has(repo.id), trigger });
			// A push landed while it was being fetched: go once more.
			if (result.again) result = await feedRepo(ctx, repo, { force: true, trigger: "push" });
			if (result.skipped) {
				tally.skipped++;
				note(dim(`-  ${repo.full_name}  nothing to do`));
			} else if (result.error) {
				tally.failed++;
				failures.push(`${repo.full_name}: ${result.error.split("\n")[0].slice(0, 300)}`);
				warn(`${repo.full_name}  ${result.error.split("\n")[0].slice(0, 300)}`);
			} else {
				tally.synced++;
				if (!quiet) ok(`${repo.full_name}  ${dim(describe(result.detail))}`);
			}
		});

		const line = `${tally.synced} synced, ${tally.failed} failed${tally.skipped ? `, ${tally.skipped} skipped` : ""}`;
		if (tally.failed) warn(line);
		else if (!quiet || tally.synced) ok(line);
		if (tally.failed) process.exitCode = 1;
		return { ...tally, failures };
	} finally {
		process.removeListener("SIGINT", onSignal);
		process.removeListener("SIGTERM", onSignal);
		release();
	}
}

/**
 * The refs a git bundle holds, read from its header: a signature line, then
 * `<sha> <ref>` lines up to an empty line, after which the pack begins.
 * Returns null when `head` stops before the header does.
 */
export function bundleRefs(head) {
	const end = head.indexOf("\n\n");
	if (end < 0) return null;
	const lines = head.subarray(0, end).toString("utf8").split("\n");
	if (!/^# v[23] git bundle$/.test(lines[0])) throw new FeedError("that file is not a git bundle");
	const refs = new Map();
	for (const line of lines.slice(1)) {
		// "-<sha>" is a commit the bundle expects you to have; "@" a capability.
		const m = /^([0-9a-f]{40,64}) (refs\/.+)$/.exec(line);
		if (m) refs.set(m[2], m[1]);
		else if (line.startsWith("-")) throw new FeedError("the bundle is incomplete: it depends on commits it does not contain");
	}
	return refs;
}

/** The newest bundle of a repo too large for Artifacts. */
async function newestBundle(deployment, repo) {
	const { bundles } = await deployment.get(`/repos/${repo.id}/bundles`);
	if (!bundles.length) throw new FeedError("no bundle is stored for it");
	return bundles[0];
}

/** Reads only as much of the stored bundle as its list of refs takes. */
async function storedBundleRefs(deployment, repo) {
	const bundle = await newestBundle(deployment, repo);
	for (let bytes = 256 * 1024; ; bytes *= 8) {
		const res = await deployment.request("GET", `/repos/${repo.id}/bundle`, { query: { name: bundle.name }, headers: { Range: `bytes=0-${bytes - 1}` } });
		if (!res.ok) throw new FeedError(`reading the bundle failed: HTTP ${res.status}`);
		const refs = bundleRefs(Buffer.from(await res.arrayBuffer()));
		if (refs) return refs;
		if (bytes >= bundle.size) throw new FeedError("the stored bundle has no readable header");
	}
}

/** Saves the newest stored bundle to `file`. */
export async function downloadBundle(deployment, repo, file) {
	const bundle = await newestBundle(deployment, repo);
	const res = await deployment.request("GET", `/repos/${repo.id}/bundle`, { query: { name: bundle.name } });
	if (!res.ok || !res.body) throw new FeedError(`downloading the bundle failed: HTTP ${res.status}`);
	await pipeline(Readable.fromWeb(res.body), createWriteStream(file));
	if (statSync(file).size !== bundle.size) throw new FeedError(`the download is ${statSync(file).size} bytes, the stored bundle ${bundle.size}`);
	return bundle;
}

const GIT_QUIET_ENV = { GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

/**
 * The deep check: actually restores the backup into a scratch folder, has
 * git check that every object is there, and returns the refs it holds.
 */
async function restoredRefs(deployment, repo, scratch) {
	const dir = join(scratch, "restored.git");
	let source;
	let auth = {};
	if (repo.storage === "r2-bundle") {
		source = join(scratch, "stored.bundle");
		await downloadBundle(deployment, repo, source);
	} else {
		const { clones } = await deployment.post(`/repos/${repo.id}/clone-token`);
		const main = clones.find((c) => c.label === "Repository");
		if (!main) throw new FeedError("the backup has no repository to read");
		source = main.remote;
		auth = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: `Authorization: Bearer ${main.token}` };
	}
	const env = { ...process.env, ...GIT_QUIET_ENV, ...auth };
	const cloned = await run("git", ["clone", "--mirror", "--quiet", source, dir], env);
	if (cloned.code !== 0) throw new FeedError(`restoring it failed: ${cloned.err.trim().split("\n").pop()}`);
	const fsck = await run("git", ["-C", dir, "fsck", "--connectivity-only", "--no-dangling"], env);
	if (fsck.code !== 0) throw new FeedError(`the restored copy is damaged: ${(fsck.err || fsck.out).trim().split("\n").pop()}`);
	const listed = await run("git", ["-C", dir, "for-each-ref", "--format=%(objectname)%09%(refname)"], env);
	const refs = new Map();
	for (const line of listed.out.split("\n")) {
		const [sha, ref] = line.split("\t");
		if (sha && ref) refs.set(ref, sha);
	}
	return refs;
}

/** Compares what one backup holds with what GitHub has right now. */
export async function compareRefs(source, backup) {
	const missing = [];
	const different = [];
	const stale = [];
	for (const [ref, sha] of source) {
		if (!backup.has(ref)) missing.push(ref);
		else if (backup.get(ref) !== sha) different.push(ref);
	}
	for (const ref of backup.keys()) {
		if (!ref.startsWith("refs/backup/") && !source.has(ref) && /^refs\/(heads|tags|pull)\//.test(ref)) stale.push(ref);
	}
	return { missing, different, stale, refs: source.size, kept: [...backup.keys()].filter((r) => r.startsWith("refs/backup/")).length };
}

/**
 * `verify`: proves the backup rather than trusting its own status. Every
 * branch, tag and pull request head on GitHub must be in the backup at the
 * same commit. With --deep each backup is also restored into a scratch
 * folder and checked by git, object by object.
 */
export async function verify(ui, state, args = []) {
	const { say, ok, warn, dim } = ui;
	const term = args.find((a) => !a.startsWith("--"));
	const deployment = new Deployment(state.url, state.password);
	const token = await githubToken();
	const status = await deployment.get("/status");
	const repos = status.repos.filter((r) => r.backed_up && (!term || matches(r, term)));
	if (!repos.length) throw new FeedError(term ? `No backed-up repository named "${term}".` : "Nothing is backed up yet.");

	const deep = flag(args, "deep");
	const bad = [];
	let checked = 0;
	let good = 0;
	let refs = 0;
	await pool(repos, deep ? 2 : 4, async (repo) => {
		const scratch = deep ? mkdtempSync(join(tmpdir(), "gh-backup-verify-")) : null;
		try {
			const source = await lsRemote(`https://github.com/${repo.full_name}.git`, gitBasicAuth(token), LIVE);
			let backup = new Map();
			// An empty repository has nothing stored, and nothing to compare.
			if (deep && repo.storage && source.size) {
				backup = await restoredRefs(deployment, repo, scratch);
			} else if (repo.storage === "r2-bundle") {
				backup = await storedBundleRefs(deployment, repo);
			} else if (repo.storage) {
				const { clones } = await deployment.post(`/repos/${repo.id}/clone-token`);
				const main = clones.find((c) => c.label === "Repository");
				if (!main) throw new FeedError("the backup has no repository to read");
				backup = await lsRemote(main.remote, `Bearer ${main.token}`);
			}
			const diff = await compareRefs(source, backup);
			checked++;
			refs += diff.refs;
			// A ref that only just moved on GitHub is the next feed's job, not a fault.
			const problems = [...diff.missing.map((r) => `missing ${r}`), ...diff.different.map((r) => `differs ${r}`), ...diff.stale.map((r) => `not on GitHub any more ${r}`)];
			if (problems.length) {
				bad.push(repo.full_name);
				warn(`${repo.full_name}  ${problems.slice(0, 4).join(", ")}${problems.length > 4 ? ` and ${problems.length - 4} more` : ""}`);
			} else {
				good++;
				if (!flag(args, "quiet")) ok(`${repo.full_name}  ${dim(`${diff.refs} ref(s) match${diff.kept ? `, ${diff.kept} kept snapshot(s)` : ""}${repo.storage === "r2-bundle" ? ", stored as a bundle" : ""}${deep && source.size ? ", restored and checked by git" : ""}`)}`);
			}
		} catch (err) {
			bad.push(repo.full_name);
			warn(`${repo.full_name}  ${String(err.message ?? err).slice(0, 300)}`);
		} finally {
			if (scratch) rmSync(scratch, { recursive: true, force: true });
		}
	});
	const line = `${good} of ${repos.length} repositories match GitHub exactly (${refs} refs compared${deep ? ", each one restored and checked" : ""})`;
	if (bad.length) {
		warn(`${line}; ${bad.length} do not`);
		process.exitCode = 1;
	} else ok(line);
	return { checked, good, bad, refs };
}
