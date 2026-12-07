// The feeder end to end: cli/feed.mjs on one side, the Worker's /api/feeder
// endpoints on the other, with local bare repositories standing in for
// GitHub and Artifacts and canned answers for GitHub's REST API.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { acquireLock, bundleRefs, changedQuietly, compareRefs, Deployment, feedRepo, refsFingerprint, RemoteBucket, slim } from "../cli/feed.mjs";
import { fakeEnv } from "../fixtures/fake-env.mjs";
import { applySchema, getRepo, setConfig } from "../src/db.ts";
import { cleanListing, feederDue, handleFeeder } from "../src/feeder.ts";
import { loadDeployment } from "../src/github.ts";

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();

// --- GitHub's REST and LFS APIs, canned ---

/** @type {Map<string, (url: URL, init?: RequestInit) => Response | Promise<Response>>} */
const github = new Map();
const realFetch = globalThis.fetch;
before(() => {
	globalThis.fetch = async (input, init) => {
		const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
		for (const [prefix, handler] of github) if (url.href.startsWith(prefix)) return handler(url, init);
		if (url.hostname === "api.github.com") return Response.json([]);
		throw new TypeError(`unexpected request in a test: ${url.href}`);
	};
});
after(() => {
	globalThis.fetch = realFetch;
});

// --- one deployment and one pretend GitHub per test ---

function world() {
	const root = mkdtempSync(join(tmpdir(), "gh-backup-feeder-"));
	const env = fakeEnv(root);
	const hub = join(root, "github");
	const requests = [];
	let schema;

	const fetchImpl = async (input, init = {}) => {
		const url = new URL(input);
		const headers = new Headers(init.headers);
		// A real client adds this when it sends; the Worker insists on it.
		if (init.body != null) headers.set("content-length", String(init.body.size ?? init.body.length));
		const request = new Request(url, { method: init.method, headers, body: init.body });
		requests.push(`${request.method} ${url.pathname}`);
		if (url.pathname === "/api/session") return Response.json({ token: "ghbs.test" });
		if (!url.pathname.startsWith("/api/feeder/")) return Response.json({ error: "not found" }, { status: 404 });
		// The Worker applies the schema once per instance; here every test has its own database.
		await (schema ??= applySchema(env.DB));
		try {
			return await handleFeeder(request, env, url, await loadDeployment(env.DB), url.pathname.slice("/api/feeder".length));
		} catch (err) {
			return Response.json({ error: String(err.message ?? err) }, { status: 500 });
		}
	};
	const deployment = new Deployment("https://backup.test", "password", fetchImpl);
	const ctx = { deployment, token: null, instance: "test-1", githubUrl: hub, tmp: root };

	let nextId = 100;
	/** Creates `owner/name` on the pretend GitHub with one commit, and a checkout to push more from. */
	const repo = (fullName, extra = {}) => {
		const bare = join(hub, `${fullName}.git`);
		const work = join(root, "work", fullName);
		mkdirSync(join(bare, ".."), { recursive: true });
		mkdirSync(join(work, ".."), { recursive: true });
		git(root, "init", "--bare", "-q", "-b", "main", bare);
		git(root, "clone", "-q", bare, work);
		git(work, "checkout", "-q", "-b", "main");
		const commit = (file, content) => {
			writeFileSync(join(work, file), content);
			git(work, "add", "-A");
			git(work, "commit", "-q", "-m", file);
			git(work, "push", "-q", "origin", "HEAD:main");
			return git(work, "rev-parse", "HEAD");
		};
		const head = commit("README.md", `# ${fullName}\n`);
		const [owner] = fullName.split("/");
		const listing = { id: nextId++, full_name: fullName, private: true, fork: false, archived: false, has_wiki: false, default_branch: "main", pushed_at: "2026-01-01T00:00:00Z", owner: { id: owner === "octo" ? 1 : 2, login: owner, type: owner === "octo" ? "User" : "Organization" }, ...extra };
		return { listing, bare, work, commit, head };
	};
	// A listing is stamped to the millisecond and "gone" means "not seen in
	// the newest one", so two listings need different stamps. Real ones are
	// a network round trip apart; here they would otherwise be microseconds.
	const send = async (repos, complete = ["octo"], all = false) => {
		await new Promise((resolve) => setTimeout(resolve, 3));
		return deployment.post("/feeder/repos", { repos: repos.map((r) => r.listing ?? r), complete, all });
	};
	const backupRefs = (name) =>
		Object.fromEntries(
			git(env.ARTIFACTS.path(name), "for-each-ref", "--format=%(refname) %(objectname)")
				.split("\n")
				.filter(Boolean)
				.map((l) => l.split(" ")),
		);
	return { root, env, hub, ctx, deployment, repo, send, backupRefs, requests, connect: () => deployment.post("/feeder/connect", { login: "octo", id: 1 }), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("a feeder connects without a credential, and the listing decides what is due", async () => {
	const w = world();
	try {
		// Nothing works before the deployment has an owner.
		await assert.rejects(w.send([]), /no feeder is connected yet/);
		assert.deepEqual(await w.connect(), { owner: "octo" });

		const dep = await loadDeployment(w.env.DB);
		assert.equal(dep.feeder, true);
		assert.equal(dep.token, null);
		assert.equal(dep.app, null);
		assert.deepEqual(w.env.DB.rows(`SELECT key FROM config WHERE key IN ('github_token', 'private_key')`), []);

		const mine = w.repo("octo/app");
		const fork = w.repo("octo/forked", { fork: true });
		const org = w.repo("acme/tool");
		const found = await w.send([mine, fork, org], ["octo", "acme"]);
		assert.equal(found.repos, 3);
		assert.equal(found.accounts, 2);
		// Out of the box: the owner's own repos, minus forks. Another account waits to be switched on.
		assert.deepEqual(found.due.map((r) => r.full_name), ["octo/app"]);

		// A different GitHub user cannot take the deployment over.
		await assert.rejects(w.deployment.post("/feeder/connect", { login: "mallory", id: 9 }), /belongs to octo/);
	} finally {
		w.cleanup();
	}
});

test("feeds a repository end to end: git, issues and pull requests, and the run log", async () => {
	const w = world();
	try {
		await w.connect();
		const app = w.repo("octo/app");
		git(app.work, "tag", "v1");
		git(app.work, "push", "-q", "origin", "v1");
		const id = app.listing.id;
		github.set("https://api.github.com/repos/octo/app/issues?", () =>
			Response.json([
				{ id: 11, number: 1, title: "It is broken", state: "open", user: { login: "octo" }, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z", comments: 2 },
				{ id: 12, number: 2, title: "Fix it", state: "closed", user: { login: "octo" }, pull_request: {}, updated_at: "2026-01-03T00:00:00Z" },
			]),
		);
		github.set("https://api.github.com/repos/octo/app/pulls?", () => Response.json([{ id: 12, number: 2, title: "Fix it", state: "closed", merged_at: "2026-01-03T00:00:00Z", user: { login: "octo" }, updated_at: "2026-01-03T00:00:00Z" }]));
		github.set("https://api.github.com/repos/octo/app/pulls/2/reviews", () => Response.json([{ id: 5, state: "APPROVED" }]));

		const { due } = await w.send([app]);
		const result = await feedRepo(w.ctx, due[0]);
		assert.equal(result.error, undefined);
		assert.equal(result.detail.git.updated, 2);
		assert.deepEqual(result.detail.git.refs, { heads: 1, tags: 1, pulls: 0, snapshots: 0 });
		assert.deepEqual(result.detail.metadata, { labels: 0, milestones: 0, issues: 2, "issue-comments": 0, pulls: 1, "pull-comments": 0, releases: 0 });

		// The backup holds exactly what GitHub has.
		const row = await getRepo(w.env.DB, id);
		assert.deepEqual(w.backupRefs(row.artifacts_name), { "refs/heads/main": app.head, "refs/tags/v1": app.head });
		assert.equal(row.last_status, "ok");
		assert.equal(row.storage, "artifacts");
		assert.equal(row.synced_pushed_at, app.listing.pushed_at);
		assert.equal(row.run_instance, null);
		assert.ok(row.meta_cursor);

		// Metadata landed in the bucket and in the searchable index.
		const keys = [...w.env.BUCKET.objects.keys()].sort();
		assert.deepEqual(keys, [`meta/${id}/issues/1.json`, `meta/${id}/issues/2.json`, `meta/${id}/pull-reviews/2.json`, `meta/${id}/pulls/2.json`]);
		assert.equal(JSON.parse(w.env.BUCKET.objects.get(`meta/${id}/issues/1.json`)).title, "It is broken");
		assert.deepEqual(w.env.DB.rows(`SELECT kind, number, state FROM meta_items WHERE repo_id = ? ORDER BY number`, id), [
			{ kind: "issue", number: 1, state: "open" },
			{ kind: "pull", number: 2, state: "merged" },
		]);
		assert.deepEqual(w.env.DB.rows(`SELECT trigger, status FROM runs WHERE repo_id = ?`, id), [{ trigger: "feed", status: "ok" }]);

		// The token for the backup was asked for once, for the repository only.
		assert.deepEqual(w.env.ARTIFACTS.tokens.map((t) => t.scope), ["write"]);
	} finally {
		github.clear();
		w.cleanup();
	}
});

test("a second feed only touches what changed", async () => {
	const w = world();
	try {
		await w.connect();
		const app = w.repo("octo/app");
		const quiet = w.repo("octo/quiet");
		for (const r of (await w.send([app, quiet])).due) assert.equal((await feedRepo(w.ctx, r)).error, undefined);

		// Nothing pushed, nothing due.
		assert.deepEqual((await w.send([app, quiet])).due, []);

		// A push shows up in GitHub's listing as a new pushed_at.
		const second = app.commit("b.txt", "two");
		app.listing.pushed_at = "2026-02-01T00:00:00Z";
		const { due } = await w.send([app, quiet]);
		assert.deepEqual(due.map((r) => r.full_name), ["octo/app"]);
		const result = await feedRepo(w.ctx, due[0]);
		assert.equal(result.detail.git.updated, 1);
		assert.equal(w.backupRefs((await getRepo(w.env.DB, app.listing.id)).artifacts_name)["refs/heads/main"], second);

		// "Sync now" in the dashboard marks a repo; the next feed fetches it
		// again even though GitHub reports no push.
		await w.env.DB.prepare(`UPDATE repos SET dirty = 1 WHERE id = ?`).bind(quiet.listing.id).run();
		const again = (await w.send([app, quiet])).due;
		assert.deepEqual(again.map((r) => r.full_name), ["octo/quiet"]);
		const refetched = await feedRepo(w.ctx, again[0]);
		assert.notEqual(refetched.detail.git, "unchanged");

		// --all looks at everything; with no push the git step is skipped.
		const all = (await w.send([app, quiet], ["octo"], true)).due;
		assert.equal(all.length, 2);
		assert.equal((await feedRepo(w.ctx, all[0])).detail.git, "unchanged");
	} finally {
		w.cleanup();
	}
});

test("a pull request opened without a push is still backed up, though GitHub's listing never changes", async () => {
	const w = world();
	try {
		await w.connect();
		const app = w.repo("octo/app");
		const quiet = w.repo("octo/quiet");
		for (const r of (await w.send([app, quiet])).due) assert.equal((await feedRepo(w.ctx, r)).error, undefined);
		const name = (await getRepo(w.env.DB, app.listing.id)).artifacts_name;

		// Nothing is due, and nothing changed behind the listing's back either.
		let listing = await w.send([app, quiet]);
		assert.deepEqual(listing.due, []);
		assert.deepEqual(listing.watch.map((r) => r.full_name), ["octo/app", "octo/quiet"]);
		assert.deepEqual(await changedQuietly(w.ctx, listing.watch), []);

		// GitHub adds refs/pull/1/head when a pull request is opened. No push
		// happened, so pushed_at stays what it was.
		git(app.bare, "update-ref", "refs/pull/1/head", app.head);
		listing = await w.send([app, quiet]);
		assert.deepEqual(listing.due, []);
		const changed = await changedQuietly(w.ctx, listing.watch);
		assert.deepEqual(changed.map((r) => r.full_name), ["octo/app"]);

		const result = await feedRepo(w.ctx, changed[0], { force: true });
		assert.equal(result.detail.git.refs.pulls, 1);
		assert.equal(w.backupRefs(name)["refs/pull/1/head"], app.head);
		assert.deepEqual(await changedQuietly(w.ctx, (await w.send([app, quiet])).watch), []);

		// A run that did not fetch git must not claim to cover refs it never saw.
		git(app.bare, "update-ref", "refs/pull/2/head", app.head);
		const before = (await getRepo(w.env.DB, app.listing.id)).source_refs;
		const metadataOnly = await feedRepo(w.ctx, (await w.send([app, quiet], ["octo"], true)).due[0]);
		assert.equal(metadataOnly.detail.git, "unchanged");
		assert.equal((await getRepo(w.env.DB, app.listing.id)).source_refs, before);
		assert.deepEqual((await changedQuietly(w.ctx, (await w.send([app, quiet])).watch)).map((r) => r.full_name), ["octo/app"]);

		// A repository that cannot be read right now is not reported as changed.
		rmSync(quiet.bare, { recursive: true });
		assert.deepEqual((await changedQuietly(w.ctx, (await w.send([app, quiet])).watch)).map((r) => r.full_name), ["octo/app"]);
	} finally {
		w.cleanup();
	}
});

test("the fingerprint of a set of refs depends on what they are, not on their order", () => {
	const a = new Map([["refs/heads/main", "1"], ["refs/tags/v1", "2"]]);
	const b = new Map([["refs/tags/v1", "2"], ["refs/heads/main", "1"]]);
	assert.equal(refsFingerprint(a), refsFingerprint(b));
	assert.notEqual(refsFingerprint(a), refsFingerprint(new Map([...a, ["refs/pull/1/head", "3"]])));
	assert.notEqual(refsFingerprint(a), refsFingerprint(new Map([["refs/heads/main", "9"], ["refs/tags/v1", "2"]])));
	assert.match(refsFingerprint(new Map()), /^[0-9a-f]{64}$/);
});

test("force-pushed history is kept when the feeder syncs", async () => {
	const w = world();
	try {
		await w.connect();
		const app = w.repo("octo/app");
		const first = app.commit("a.txt", "one");
		assert.equal((await feedRepo(w.ctx, (await w.send([app])).due[0])).error, undefined);

		git(app.work, "reset", "-q", "--hard", "HEAD~1");
		const rewritten = (() => {
			writeFileSync(join(app.work, "c.txt"), "other");
			git(app.work, "add", "-A");
			git(app.work, "commit", "-q", "-m", "rewrite");
			git(app.work, "push", "-q", "--force", "origin", "HEAD:main");
			return git(app.work, "rev-parse", "HEAD");
		})();
		app.listing.pushed_at = "2026-03-01T00:00:00Z";
		const result = await feedRepo(w.ctx, (await w.send([app])).due[0]);
		assert.equal(result.detail.git.newSnapshots.length, 1);
		const refs = w.backupRefs((await getRepo(w.env.DB, app.listing.id)).artifacts_name);
		assert.equal(refs["refs/heads/main"], rewritten);
		assert.equal(refs[result.detail.git.newSnapshots[0]], first);
	} finally {
		w.cleanup();
	}
});

test("a failed sync is recorded, leaves the backup alone, and is retried by the next feed", async () => {
	const w = world();
	try {
		await w.connect();
		const app = w.repo("octo/app");
		assert.equal((await feedRepo(w.ctx, (await w.send([app])).due[0])).error, undefined);
		const name = (await getRepo(w.env.DB, app.listing.id)).artifacts_name;
		const before = w.backupRefs(name);

		// GitHub loses the repository (or refuses us) between the listing and the fetch.
		rmSync(app.bare, { recursive: true });
		app.listing.pushed_at = "2026-02-01T00:00:00Z";
		const failed = await feedRepo(w.ctx, (await w.send([app])).due[0]);
		assert.match(failed.error, /not appear to be a git repository|does not exist|not found/i);
		const row = await getRepo(w.env.DB, app.listing.id);
		assert.equal(row.last_status, "error");
		assert.equal(row.run_instance, null);
		assert.match(row.last_error, /git/);
		assert.deepEqual(w.backupRefs(name), before);
		assert.equal(w.env.DB.rows(`SELECT status FROM runs WHERE repo_id = ? ORDER BY id DESC LIMIT 1`, app.listing.id)[0].status, "error");

		// Still due on the next feed.
		assert.deepEqual((await w.send([app])).due.map((r) => r.full_name), ["octo/app"]);
	} finally {
		w.cleanup();
	}
});

test("a run that a dead feeder left open is taken over, not waited for", async () => {
	const w = world();
	try {
		await w.connect();
		const app = w.repo("octo/app");
		const { due } = await w.send([app]);
		// A feeder starts and is killed before it reports anything.
		const dead = await w.deployment.post(`/feeder/repos/${due[0].id}/start`, { instance: "died", trigger: "feed" });
		assert.ok(dead.plan);
		assert.equal((await getRepo(w.env.DB, due[0].id)).last_status, "running");

		// The next feed still sees it as due, and can claim it.
		const next = (await w.send([app])).due;
		assert.deepEqual(next.map((r) => r.full_name), ["octo/app"]);
		const result = await feedRepo({ ...w.ctx, instance: "alive" }, next[0]);
		assert.equal(result.error, undefined);
		assert.deepEqual(w.env.DB.rows(`SELECT status FROM runs WHERE repo_id = ? ORDER BY id`, due[0].id).map((r) => r.status), ["error", "ok"]);

		// The dead feeder's late report is refused: its run is closed.
		await assert.rejects(w.deployment.post(`/feeder/repos/${due[0].id}/finish`, { plan: dead.plan, detail: {} }), /no feeder sync in progress/);
	} finally {
		w.cleanup();
	}
});

test("a repository gone from a fully listed account is frozen; an account that was not listed is left alone", async () => {
	const w = world();
	try {
		await w.connect();
		const app = w.repo("octo/app");
		const old = w.repo("octo/old");
		const org = w.repo("acme/tool");
		await w.send([app, old, org], ["octo", "acme"]);

		// octo was listed in full and `old` is not in it; acme was not asked about at all.
		await w.send([app], ["octo"]);
		assert.ok((await getRepo(w.env.DB, old.listing.id)).gone_at);
		assert.equal((await getRepo(w.env.DB, org.listing.id)).gone_at, null);
		assert.equal((await getRepo(w.env.DB, app.listing.id)).gone_at, null);

		// It comes back if GitHub lists it again.
		await w.send([app, old], ["octo"]);
		assert.equal((await getRepo(w.env.DB, old.listing.id)).gone_at, null);
	} finally {
		w.cleanup();
	}
});

test("LFS objects are copied into the bucket and stay owed until they arrive", async () => {
	const w = world();
	try {
		await w.connect();
		const app = w.repo("octo/media");
		const payload = Buffer.from("pretend this is a large video");
		const oid = createHash("sha256").update(payload).digest("hex");
		app.commit("clip.mov", `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${payload.length}\n`);
		let served = false;
		github.set("https://github.com/octo/media.git/info/lfs/objects/batch", () => Response.json({ objects: [{ oid, size: payload.length, ...(served ? { actions: { download: { href: "https://lfs.github.com/object" } } } : { error: { code: 404, message: "gone" } }) }] }));
		github.set("https://lfs.github.com/object", () => new Response(payload));

		// First feed: GitHub cannot serve the object yet. It stays owed.
		const first = await feedRepo(w.ctx, (await w.send([app])).due[0]);
		assert.deepEqual(first.detail.lfs, { owed: 1, copied: 0, stillMissing: 1 });
		assert.equal((await getRepo(w.env.DB, app.listing.id)).lfs_count, 1);
		assert.equal(w.env.BUCKET.objects.has(`lfs/${oid.slice(0, 2)}/${oid}`), false);

		// Next feed: nothing was pushed, yet the owed object is fetched.
		served = true;
		const second = await feedRepo(w.ctx, (await w.send([app], ["octo"], true)).due[0]);
		assert.equal(second.detail.git, "unchanged");
		assert.deepEqual(second.detail.lfs, { owed: 1, copied: 1, stillMissing: 0 });
		assert.deepEqual(w.env.BUCKET.objects.get(`lfs/${oid.slice(0, 2)}/${oid}`), payload);
		assert.deepEqual(JSON.parse(w.env.BUCKET.objects.get(`lfs-manifests/${app.listing.id}.pending.json`)), []);
		assert.deepEqual(JSON.parse(w.env.BUCKET.objects.get(`lfs-manifests/${app.listing.id}.json`)), [{ oid, size: payload.length }]);
	} finally {
		github.clear();
		w.cleanup();
	}
});

test("a repository too large for Artifacts is stored as a bundle, and the next sync builds on it", async () => {
	const w = world();
	try {
		await w.connect();
		const app = w.repo("octo/big");
		const first = app.commit("big.bin", "x".repeat(5000));
		const ctx = { ...w.ctx, limits: { maxBlobBytes: 1000, maxRepoBytes: 1024 ** 3 } };
		const result = await feedRepo(ctx, (await w.send([app])).due[0]);
		assert.equal(result.error, undefined);
		assert.match(result.detail.git.oversize, /5000-byte blob/);
		const row = await getRepo(w.env.DB, app.listing.id);
		assert.equal(row.storage, "r2-bundle");
		const bundles = () => [...w.env.BUCKET.objects.keys()].filter((k) => k.startsWith(`bundles/${app.listing.id}/`));
		assert.equal(bundles().length, 1);

		// The stored bundle is a complete, cloneable repository.
		const file = join(w.root, "restored.bundle");
		writeFileSync(file, w.env.BUCKET.objects.get(bundles()[0]));
		assert.match(git(w.root, "bundle", "list-heads", file), new RegExp(`${first} refs/heads/main`));
		// verify reads its refs from the first bytes, without the pack.
		assert.deepEqual([...bundleRefs(w.env.BUCKET.objects.get(bundles()[0]).subarray(0, 4096))], [["refs/heads/main", first]]);

		// A rewrite is still noticed, because the next sync starts from that bundle.
		git(app.work, "reset", "-q", "--hard", "HEAD~1");
		writeFileSync(join(app.work, "other.bin", ""), "y".repeat(5000));
		git(app.work, "add", "-A");
		git(app.work, "commit", "-q", "-m", "rewrite");
		git(app.work, "push", "-q", "--force", "origin", "HEAD:main");
		app.listing.pushed_at = "2026-04-01T00:00:00Z";
		// Run logs are stamped to the second; a second bundle needs a later one.
		await new Promise((resolve) => setTimeout(resolve, 1100));
		const next = await feedRepo(ctx, (await w.send([app])).due[0]);
		assert.equal(next.error, undefined);
		assert.equal(next.detail.git.newSnapshots.length, 1);
		assert.equal(bundles().length, 2);
	} finally {
		w.cleanup();
	}
});

test("the bucket endpoints only reach a sync's own folders, and take large files in parts", async () => {
	const w = world();
	try {
		await w.connect();
		const bucket = new RemoteBucket(w.deployment, join(w.root, "uploads"), 10);

		for (const key of ["config/secret", "../meta/x", "meta/../../x", "", "other/1.json", "meta"]) {
			await assert.rejects(bucket.put(key, "x"), /outside what a feeder may store/, key);
		}
		assert.equal(w.env.BUCKET.objects.size, 0);

		assert.equal(await bucket.head("meta/1/a.json"), null);
		assert.equal(await bucket.get("meta/1/a.json"), null);
		await bucket.put("meta/1/a.json", JSON.stringify({ a: 1 }));
		assert.deepEqual(await bucket.head("meta/1/a.json"), { size: 7 });
		assert.deepEqual(await (await bucket.get("meta/1/a.json")).json(), { a: 1 });

		// A stream has no length until it has all arrived: it is spooled, then sent.
		await bucket.put("meta/1/stream.bin", new Response("streamed body").body);
		assert.equal(w.env.BUCKET.objects.get("meta/1/stream.bin").toString(), "streamed body");

		// 35 bytes in parts of 10.
		const file = join(w.root, "large.bin");
		writeFileSync(file, "0123456789".repeat(3) + "abcde");
		await bucket.putFile("bundles/1/large.bundle", file);
		assert.equal(w.env.BUCKET.objects.get("bundles/1/large.bundle").toString(), "0123456789".repeat(3) + "abcde");
		// The 13-byte stream above took 2 parts, this file 4.
		assert.equal(w.requests.filter((r) => r === "PUT /api/feeder/r2/multipart").length, 6);
		assert.equal(w.requests.filter((r) => r === "POST /api/feeder/r2/multipart/complete").length, 2);
		assert.equal(w.env.BUCKET.uploads.size, 0);
	} finally {
		w.cleanup();
	}
});

test("a deployment that reads GitHub itself refuses a feeder", async () => {
	const w = world();
	try {
		await applySchema(w.env.DB);
		await setConfig(w.env.DB, { owner: "octo", owner_id: "1", github_token: "stored" });
		await assert.rejects(w.connect(), /already connected as octo with a stored token/);
		await assert.rejects(w.send([]), /reads GitHub itself/);
		// And asking to be a feeder did not quietly switch the mode.
		assert.equal((await loadDeployment(w.env.DB)).feeder, false);
	} finally {
		w.cleanup();
	}
});

test("a listing is taken only when every repository in it is well formed", () => {
	const good = { id: 1, full_name: "octo/app", private: true, fork: false, archived: false, has_wiki: true, default_branch: "main", pushed_at: "2026-01-01T00:00:00Z", owner: { id: 1, login: "octo", type: "User" } };
	assert.deepEqual(cleanListing([good]), [good]);
	// Extra fields GitHub sends are dropped before anything is stored.
	assert.deepEqual(cleanListing([{ ...good, description: "x", permissions: { admin: true } }]), [good]);
	assert.deepEqual(slim({ ...good, description: "x", owner: { ...good.owner, avatar_url: "y" } }), good);
	for (const bad of [null, "x", [{}], [{ ...good, id: "1" }], [{ ...good, full_name: "octo/app/../x" }], [{ ...good, full_name: "other/app" }], [{ ...good, owner: null }], [{ ...good, owner: { id: 0, login: "octo" } }]]) {
		assert.equal(cleanListing(bad), null, JSON.stringify(bad));
	}
	// An empty repository has never been pushed to.
	assert.equal(cleanListing([{ ...good, pushed_at: null }])[0].pushed_at, null);
});

test("what is due: never synced, changed, marked, failed or left open; not what is switched off or gone", () => {
	const now = new Date().toISOString();
	const base = { override: 1, gone_at: null, dirty: 0, last_status: "ok", pushed_at: "a", synced_pushed_at: "a", last_success_at: now, last_run_at: now };
	const due = (changes) => feederDue([{ ...base, ...changes }]).length === 1;
	assert.equal(due({}), false);
	assert.equal(due({ last_status: null, last_success_at: null }), true);
	assert.equal(due({ pushed_at: "b" }), true);
	assert.equal(due({ dirty: 1 }), true);
	assert.equal(due({ last_status: "error" }), true);
	assert.equal(due({ last_status: "running" }), true);
	assert.equal(due({ last_status: "queued" }), true);
	// Issues and releases change without a push, so everything is looked at daily.
	assert.equal(due({ last_success_at: new Date(Date.now() - 25 * 3600 * 1000).toISOString() }), true);
	assert.equal(due({ override: 0, pushed_at: "b" }), false);
	assert.equal(due({ gone_at: now, pushed_at: "b" }), false);
	assert.equal(feederDue([{ ...base }], true).length, 1);
});

test("only one feeder runs at a time, and a dead one does not block the next", async () => {
	const dir = join(mkdtempSync(join(tmpdir(), "gh-backup-lock-")), "lock");
	try {
		const release = await acquireLock(dir);
		assert.equal(typeof release, "function");
		assert.equal(await acquireLock(dir), null);
		release();
		assert.equal(existsSync(dir), false);

		// Left behind by a process that no longer exists.
		mkdirSync(dir);
		writeFileSync(join(dir, "pid"), "999999999");
		const second = await acquireLock(dir);
		assert.equal(typeof second, "function");
		second();
	} finally {
		rmSync(join(dir, ".."), { recursive: true, force: true });
	}
});

test("verify reports refs that are missing, different or no longer on GitHub, and ignores kept snapshots", async () => {
	const source = new Map([
		["refs/heads/main", "a"],
		["refs/heads/new", "b"],
		["refs/tags/v1", "c"],
		["refs/pull/1/head", "d"],
	]);
	const backup = new Map([
		["refs/heads/main", "a"],
		["refs/tags/v1", "moved"],
		["refs/pull/1/head", "d"],
		["refs/heads/deleted", "e"],
		["refs/backup/deleted/20260101T000000Z/heads/old", "f"],
	]);
	assert.deepEqual(await compareRefs(source, backup), { missing: ["refs/heads/new"], different: ["refs/tags/v1"], stale: ["refs/heads/deleted"], refs: 4, kept: 1 });
	assert.deepEqual(await compareRefs(source, new Map(source)), { missing: [], different: [], stale: [], refs: 4, kept: 0 });
});

test("a bundle's refs are read from its header alone", () => {
	const a = "a".repeat(40);
	const b = "b".repeat(40);
	const header = (lines) => Buffer.from(`${lines.join("\n")}\n\nPACK....`);
	assert.deepEqual([...bundleRefs(header(["# v2 git bundle", `${a} refs/heads/main`, `${b} refs/backup/deleted/20260101T000000Z/heads/old`, `${a} HEAD`]))], [
		["refs/heads/main", a],
		["refs/backup/deleted/20260101T000000Z/heads/old", b],
	]);
	assert.deepEqual([...bundleRefs(header(["# v3 git bundle", "@object-format=sha1", `${a} refs/tags/v1`]))], [["refs/tags/v1", a]]);
	// Not enough of the file yet: ask for more.
	assert.equal(bundleRefs(Buffer.from(`# v2 git bundle\n${a} refs/heads/ma`)), null);
	// A bundle that needs commits it does not carry is not a backup.
	assert.throws(() => bundleRefs(header(["# v2 git bundle", `-${b} earlier`, `${a} refs/heads/main`])), /incomplete/);
	assert.throws(() => bundleRefs(header(["<html>", "nope"])), /not a git bundle/);
});
