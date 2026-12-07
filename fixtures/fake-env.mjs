// A stand-in for the Worker's bindings, good enough to run the feeder
// endpoints and the shared sync code under `node --test`:
//
//   DB         D1's API over node:sqlite
//   BUCKET     R2 in memory, including multipart uploads
//   ARTIFACTS  each backup is a local bare git repository

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

class Statement {
	constructor(db, sql, params = []) {
		this.db = db;
		this.sql = sql;
		this.params = params;
	}
	bind(...params) {
		for (const p of params) if (p === undefined) throw new Error(`D1 does not accept undefined (${this.sql.slice(0, 60)})`);
		return new Statement(this.db, this.sql, params);
	}
	#rows() {
		const stmt = this.db.prepare(this.sql);
		// Statements that return rows are read; the rest are run.
		if (/^\s*(select|pragma)/i.test(this.sql) || /\breturning\b/i.test(this.sql)) return stmt.all(...this.params).map((r) => ({ ...r }));
		stmt.run(...this.params);
		return [];
	}
	async first() {
		return this.#rows()[0] ?? null;
	}
	async all() {
		return { results: this.#rows() };
	}
	async run() {
		return { results: this.#rows(), success: true };
	}
	exec() {
		return { results: this.#rows(), success: true };
	}
}

export class FakeD1 {
	constructor() {
		this.db = new DatabaseSync(":memory:");
	}
	prepare(sql) {
		return new Statement(this.db, sql);
	}
	async batch(statements) {
		this.db.exec("BEGIN");
		try {
			const out = statements.map((s) => s.exec());
			this.db.exec("COMMIT");
			return out;
		} catch (err) {
			this.db.exec("ROLLBACK");
			throw err;
		}
	}
	/** For assertions. */
	rows(sql, ...params) {
		return this.db.prepare(sql).all(...params).map((r) => ({ ...r }));
	}
}

async function bytesOf(value) {
	if (typeof value === "string") return Buffer.from(value);
	if (value instanceof ReadableStream) return Buffer.from(await new Response(value).arrayBuffer());
	if (value instanceof Blob) return Buffer.from(await value.arrayBuffer());
	return Buffer.from(value);
}

export class FakeR2 {
	constructor() {
		this.objects = new Map();
		this.uploads = new Map();
	}
	async head(key) {
		const body = this.objects.get(key);
		return body ? { key, size: body.length } : null;
	}
	async get(key) {
		const body = this.objects.get(key);
		if (!body) return null;
		const response = () => new Response(body);
		return { key, size: body.length, body: response().body, json: () => response().json(), text: () => response().text() };
	}
	async put(key, value) {
		const body = await bytesOf(value);
		this.objects.set(key, body);
		return { key, size: body.length };
	}
	async delete(keys) {
		for (const key of [keys].flat()) this.objects.delete(key);
	}
	async list({ prefix = "" } = {}) {
		const objects = [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort().map((key) => ({ key, size: this.objects.get(key).length }));
		return { objects, truncated: false };
	}
	async createMultipartUpload(key) {
		const uploadId = `upload-${this.uploads.size + 1}`;
		this.uploads.set(uploadId, { key, parts: new Map() });
		return this.resumeMultipartUpload(key, uploadId);
	}
	resumeMultipartUpload(key, uploadId) {
		const uploads = this.uploads;
		const objects = this.objects;
		const state = () => {
			const upload = uploads.get(uploadId);
			if (!upload || upload.key !== key) throw new Error("no such upload");
			return upload;
		};
		return {
			key,
			uploadId,
			async uploadPart(partNumber, value) {
				const body = await bytesOf(value);
				state().parts.set(partNumber, body);
				return { partNumber, etag: `etag-${partNumber}-${body.length}` };
			},
			async abort() {
				uploads.delete(uploadId);
			},
			async complete(parts) {
				const upload = state();
				const body = Buffer.concat(parts.map((p) => upload.parts.get(p.partNumber)));
				objects.set(key, body);
				uploads.delete(uploadId);
				return { key, size: body.length };
			},
		};
	}
}

/** Artifacts, with every repository a bare git repo under `root`. */
export class FakeArtifacts {
	constructor(root) {
		this.root = root;
		this.tokens = [];
		mkdirSync(root, { recursive: true });
	}
	path(name) {
		return join(this.root, `${name}.git`);
	}
	async create(name) {
		execFileSync("git", ["init", "--bare", "-q", "-b", "main", this.path(name)], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
	}
	async get(name) {
		const remote = this.path(name);
		if (!existsSync(remote)) throw new Error(`no repository named ${name}`);
		const tokens = this.tokens;
		return {
			info: async () => ({ remote }),
			// A local path takes no credential; an empty token keeps git from being handed one.
			createToken: async (scope, ttl) => {
				tokens.push({ name, scope, ttl });
				return { plaintext: "", expiresAt: new Date(Date.now() + ttl * 1000).toISOString() };
			},
			[Symbol.dispose]() {},
		};
	}
}

export function fakeEnv(root) {
	return { DB: new FakeD1(), BUCKET: new FakeR2(), ARTIFACTS: new FakeArtifacts(join(root, "artifacts")) };
}
