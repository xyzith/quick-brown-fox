import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, test } from "node:test";
import {
	generateSigningKey,
	REPO_STALE,
	signAuthorization,
	signRepoConfig,
} from "@fox/shared";
import { generateKeyPair, SignJWT } from "jose";
import { createApp } from "../src/app.ts";
import { DailyStore } from "../src/daily.ts";
import { HUB_MIGRATIONS } from "../src/migrations.ts";
import { RepoError, RepoStore } from "../src/repos.ts";
import { TicketStore } from "../src/tickets.ts";

const S = {
	name: "other-repo",
	url: "git@example.invalid:o/other-repo.git",
	path: "work/other-repo",
	deploy: "",
};
const tmp = mkdtempSync(join(tmpdir(), "fox-repos-test-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

describe("RepoStore (FOX-128)", () => {
	test("add and put keep the signed config; name and path stay; bad settings are refused", async () => {
		const key = await generateSigningKey();
		const store = new RepoStore(":memory:");
		const r = store.add(await signRepoConfig(key, S));
		assert.equal(r.name, "other-repo");
		assert.equal(r.config?.body.url, S.url);
		assert.deepEqual(
			store.list().map((x) => x.name),
			["other-repo"],
		);
		assert.throws(
			() => store.add(r.config),
			(e) => e instanceof RepoError && /already exists/.test(e.message),
		);
		const samePath = await signRepoConfig(key, { ...S, name: "b" });
		assert.throws(() => store.add(samePath), /already uses path/);
		const put = store.put(
			"other-repo",
			await signRepoConfig(key, { ...S, deploy: "echo hi" }),
			r.config?.id,
		);
		assert.equal(put.deploy, "echo hi");
		await assert.rejects(
			async () =>
				store.put(
					"other-repo",
					await signRepoConfig(key, { ...S, path: "work/elsewhere" }),
					put.config?.id,
				),
			/path cannot be changed/,
		);
		await assert.rejects(
			async () =>
				store.put(
					"other-repo",
					await signRepoConfig(key, { ...S, name: "c" }),
					put.config?.id,
				),
			/cannot be renamed/,
		);
		await assert.rejects(
			async () => store.put("nope", await signRepoConfig(key, S), undefined),
			/No repo named nope/,
		);
		await assert.rejects(
			async () =>
				store.add(await signRepoConfig(key, { ...S, path: "/srv/x" })),
			/Bad repo settings: path/,
		);
		assert.throws(() => store.add({ name: "x" }), /not a signed repo config/);
		store.close();
	});
});

describe("a save names the version it was made from", () => {
	const stale = (e: unknown) =>
		e instanceof RepoError && e.status === 409 && e.message === REPO_STALE;

	test("another version stored since: refused, the row and its proposal stay", async () => {
		const key = await generateSigningKey();
		const store = new RepoStore(":memory:");
		const first = store.add(await signRepoConfig(key, S)).config?.id;
		const next = await signRepoConfig(key, { ...S, deploy: "echo b" });
		store.put(S.name, next, first);
		store.propose(S.name, { script: "echo p", note: "n" });
		const late = await signRepoConfig(key, { ...S, url: "late" });
		for (const version of [first, undefined])
			assert.throws(() => store.put(S.name, late, version), stale);
		assert.deepEqual(store.get(S.name)?.config, next);
		assert.equal(store.get(S.name)?.deploy, "echo b");
		assert.ok(store.proposal(S.name));
		store.put(S.name, late, next.id);
		assert.equal(store.get(S.name)?.url, "late");
		store.close();
	});

	test("an unsigned repo's first save names none; a second page that saw it unsigned is refused", async () => {
		const key = await generateSigningKey();
		const file = join(tmp, "unsigned.db");
		const store = new RepoStore(file);
		const db = new DatabaseSync(file);
		db.prepare("INSERT INTO repos (name, path) VALUES (?, ?)").run(
			S.name,
			S.path,
		);
		db.close();
		const config = await signRepoConfig(key, S);
		store.put(S.name, config, undefined);
		assert.deepEqual(store.get(S.name)?.config, config);
		const late = await signRepoConfig(key, { ...S, url: "late" });
		assert.throws(() => store.put(S.name, late, undefined), stale);
		store.close();
	});
});

describe("the Claude cloud switch (FOX-322)", () => {
	test("off by default, per repo, only for a listed one, gone with it", async () => {
		const key = await generateSigningKey();
		const store = new RepoStore(":memory:");
		store.add(await signRepoConfig(key, S));
		store.add(await signRepoConfig(key, { ...S, name: "b", path: "work/b" }));
		assert.equal(store.cloud(S.name), false);
		store.setCloud(S.name, true);
		assert.equal(store.cloud(S.name), true);
		assert.equal(store.cloud("b"), false);
		assert.ok(!JSON.stringify(store.list()).includes("cloud"));
		assert.throws(() => store.setCloud("nope", true), /No repo named nope/);
		store.remove(S.name);
		store.add(await signRepoConfig(key, S));
		assert.equal(store.cloud(S.name), false);
		store.close();
	});
});

describe("deleting a repo (FOX-134)", () => {
	const TEAM = "https://example-team.cloudflareaccess.com";
	const OWNER = "owner@example.com";

	async function hub() {
		const { publicKey, privateKey } = await generateKeyPair("RS256");
		const repos = new RepoStore(":memory:");
		const key = await generateSigningKey();
		repos.add(await signRepoConfig(key, S));
		repos.add(
			await signRepoConfig(key, { ...S, name: "kept", path: "work/kept" }),
		);
		const tickets = new TicketStore(":memory:", undefined, repos);
		const daily = new DailyStore(":memory:");
		const made = createApp({
			config: {
				issuer: TEAM,
				aud: { hub: "aud-hub", admin: "aud-admin" },
				owners: [OWNER],
			},
			accessKey: publicKey,
			tickets,
			repos,
			daily,
		});
		const now = Math.floor(Date.now() / 1000);
		const jwt = await new SignJWT({ email: OWNER })
			.setProtectedHeader({ alg: "RS256" })
			.setIssuer(TEAM)
			.setAudience("aud-admin")
			.setIssuedAt(now)
			.setExpirationTime(now + 600)
			.sign(privateKey);
		return {
			repos,
			tickets,
			daily,
			dailyRepos: async (): Promise<string[]> => {
				const res = await made.app.request("/admin/api/daily", {
					headers: { "Cf-Access-Jwt-Assertion": jwt },
				});
				const { records } = await res.json();
				return records.map((r: { repo: string }) => r.repo);
			},
			names: () => repos.list().map((r) => r.name),
			draft: (repo: string) =>
				tickets.create(
					{ title: "T", repo, story: "s", acceptance: ["a"] },
					"user",
				).id,
			del: (name: string, headers: Record<string, string> = {}) =>
				made.app.request(`/admin/api/repos/${name}`, {
					method: "DELETE",
					headers: {
						"Cf-Access-Jwt-Assertion": jwt,
						"X-Fox": "1",
						...headers,
					},
				}),
			setCloud: (name: string, body: unknown, headers = {}) =>
				made.app.request(`/admin/api/repos/${name}/cloud`, {
					method: "PUT",
					headers: {
						"Cf-Access-Jwt-Assertion": jwt,
						"X-Fox": "1",
						"Content-Type": "application/json",
						...headers,
					},
					body: JSON.stringify(body),
				}),
			close: () => {
				made.close();
				tickets.close();
				repos.close();
			},
		};
	}

	test("the cloud switch's route takes only on or off, with X-Fox (FOX-322)", async () => {
		const h = await hub();
		for (const bad of [{}, { cloud: "yes" }])
			assert.equal((await h.setCloud(S.name, bad)).status, 400);
		assert.notEqual(
			(await h.setCloud(S.name, { cloud: true }, { "X-Fox": "" })).status,
			200,
		);
		assert.equal(h.repos.cloud(S.name), false);
		assert.equal((await h.setCloud(S.name, { cloud: true })).status, 200);
		assert.equal(h.repos.cloud(S.name), true);
		h.close();
	});

	test("takes the repo off the list and cancels its drafts only", async () => {
		const h = await hub();
		const mine = h.draft(S.name);
		const other = h.draft("kept");
		h.repos.propose(S.name, { script: "echo hi", note: "n" });
		const res = await h.del(S.name);
		assert.equal(res.status, 200);
		assert.deepEqual(h.names(), ["kept"]);
		assert.equal(h.repos.proposal(S.name), undefined, "its proposal goes too");
		assert.equal(h.tickets.get(mine)?.status, "cancelled");
		assert.equal(h.tickets.get(other)?.status, "draft");
		assert.equal((await h.del(S.name)).status, 400, "already gone");
		h.close();
	});

	test("refused with an open ticket past draft, naming it; nothing changes", async () => {
		const h = await hub();
		const draft = h.draft(S.name);
		const open = h.draft(S.name);
		const t = h.tickets.get(open);
		assert.ok(t);
		h.tickets.setStatusByUser(
			open,
			"ready",
			undefined,
			await signAuthorization(await generateSigningKey(), t),
		);
		const res = await h.del(S.name);
		assert.equal(res.status, 400);
		const { error } = await res.json();
		assert.match(error, new RegExp(`FOX-${open} T \\(ready\\)`));
		assert.doesNotMatch(error, new RegExp(`FOX-${draft}\\b`));
		assert.deepEqual(h.names(), ["kept", S.name]);
		assert.equal(h.tickets.get(draft)?.status, "draft");
		h.close();
	});

	test("its daily test records are no longer served (FOX-284)", async () => {
		const h = await hub();
		const suite = { pass: 1, fail: 0, skip: 0, ok: true, failed: [], tail: "" };
		for (const repo of [S.name, "kept"])
			h.daily.add(
				{
					repo,
					commit: "a".repeat(40),
					at: "2026-01-01T00:00:00.000Z",
					unit: suite,
					e2e: suite,
				},
				"nova",
			);
		assert.deepEqual(await h.dailyRepos(), ["kept", S.name]);
		await h.del(S.name);
		assert.deepEqual(await h.dailyRepos(), ["kept"]);
		h.close();
	});

	test("needs the X-Fox header", async () => {
		const h = await hub();
		assert.equal((await h.del(S.name, { "X-Fox": "" })).status, 403);
		assert.deepEqual(h.names(), ["kept", S.name]);
		h.close();
	});
});

describe("hub migration 0004-repos-json (FOX-128)", () => {
	const m = HUB_MIGRATIONS.find((x) => x.id === "0004-repos-json");
	const withEnv = (env: Record<string, string>, f: () => void) => {
		const old = Object.fromEntries(
			Object.keys(env).map((k) => [k, process.env[k]]),
		);
		Object.assign(process.env, env);
		try {
			f();
		} finally {
			for (const [k, v] of Object.entries(old))
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
		}
	};
	const rows = (db: DatabaseSync) =>
		db
			.prepare(
				"SELECT name, path, url, deploy, config FROM repos ORDER BY name",
			)
			.all()
			.map((r) => ({ ...r }));

	test("imports the list file as unsigned repos, with the clone's fox-sync URL; a hub.db with repos is left alone", () => {
		assert.ok(m);
		const home = join(tmp, "home");
		const clone = join(home, "work/other-repo");
		mkdirSync(clone, { recursive: true });
		execFileSync("git", ["-C", clone, "init", "-q"]);
		execFileSync("git", [
			"-C",
			clone,
			"remote",
			"add",
			"fox-sync",
			"/srv/up.git",
		]);
		const file = join(tmp, "repos.json");
		writeFileSync(
			file,
			JSON.stringify([
				{ name: "other-repo", path: "work/other-repo" },
				{ name: "gone", path: "work/gone" },
			]),
		);
		const db = new DatabaseSync(":memory:");
		withEnv({ HOME: home, FOX_REPOS: file }, () => m.run(db));
		assert.deepEqual(rows(db), [
			{ name: "gone", path: "work/gone", url: "", deploy: "", config: null },
			{
				name: "other-repo",
				path: "work/other-repo",
				url: "/srv/up.git",
				deploy: "",
				config: null,
			},
		]);
		writeFileSync(file, JSON.stringify([{ name: "new", path: "work/new" }]));
		withEnv({ HOME: home, FOX_REPOS: file }, () => m.run(db));
		assert.equal(rows(db).length, 2, "repos already there: nothing imported");
	});

	test("a fresh install with no list file: an empty repos table", () => {
		assert.ok(m);
		const db = new DatabaseSync(":memory:");
		withEnv(
			{ HOME: join(tmp, "empty"), FOX_REPOS: join(tmp, "missing.json") },
			() => m.run(db),
		);
		assert.deepEqual(rows(db), []);
	});
});

describe("Deploy script proposals (FOX-131)", () => {
	const p = { script: "echo new", note: "Deploys to example" };

	test("one per repo, the newest; never part of the rows runners get", async () => {
		const key = await generateSigningKey();
		const store = new RepoStore(":memory:");
		store.add(await signRepoConfig(key, S));
		const before = store.list();
		store.propose("other-repo", { script: "echo old", note: "old" });
		store.propose("other-repo", p);
		assert.deepEqual(store.proposal("other-repo"), p);
		assert.deepEqual(store.list(), before);
		assert.throws(() => store.propose("nope", p), /No repo named nope/);
		assert.throws(
			() => store.propose("other-repo", { ...p, note: "" }),
			(e) => e instanceof RepoError && /note is empty/.test(e.message),
		);
		assert.deepEqual(store.proposal("other-repo"), p);
		store.discard("other-repo");
		assert.equal(store.proposal("other-repo"), undefined);
		store.close();
	});

	test("saving a deploy script settles it; a Save of the URL alone keeps it", async () => {
		const key = await generateSigningKey();
		const store = new RepoStore(":memory:");
		const save = async (change: object) =>
			store.put(
				"other-repo",
				await signRepoConfig(key, { ...S, deploy: "echo a", ...change }),
				store.get("other-repo")?.config?.id,
			);
		store.add(await signRepoConfig(key, { ...S, deploy: "echo a" }));
		store.propose("other-repo", p);
		await save({ url: "git@example.invalid:o/moved.git" });
		assert.deepEqual(store.proposal("other-repo"), p);
		await save({ deploy: "echo edited by hand" });
		assert.equal(store.proposal("other-repo"), undefined);
		// The same script proposed again: saving it as it is settles it too.
		store.propose("other-repo", { ...p, script: "echo a" });
		await save({});
		assert.equal(store.proposal("other-repo"), undefined);
		store.close();
	});
});
