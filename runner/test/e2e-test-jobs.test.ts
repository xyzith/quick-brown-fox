/**
 * FOX-122 end to end: a ticket session's `ticket test unit|e2e` becomes a
 * job the hub queues and hands to a runner with that test capability
 * (`test-unit` / `test-e2e`, FOX-121's caps) and a free test slot (test
 * concurrency, default 1, apart from the ticket limit). The session's
 * runner makes a commit of the worktree as it is (not touching it), pushes
 * it to fox-sync's `refs/fox/test/<job>` and sends the job; the
 * executing runner checks the owner's start grant itself, fetches exactly
 * that ref, runs the scripts in a temp worktree and cleans up after.
 *
 * Each test its own hub (hub.db file) with a NOVA runner (the session's)
 * and a Lab runner (any runner, FOX-106), each with its own home and a
 * clone of one bare `fox-sync`. Lab dials the hub through a WebSocket
 * proxy, so a test can rewrite the job frame the hub sends it (AC3, AC4).
 * The canonical copy's `.fox/test-*` are fakes: they note in a marker
 * file where (cwd, the clone's git dir), at which commit and with which
 * file contents they ran, sleep `slow.txt` seconds and fail when
 * `fail.txt` says 1.
 *
 * Interfaces this file assumes (FOX-122 leaves them open), kept here:
 * - caps `test-unit` / `test-e2e` through `PUT /admin/api/runners/:id/caps`;
 * - the `ticket test` JSON result carries `job` (the job id) and `ranOn`
 *   (the executing runner, id or name); past the foreground wait it prints
 *   `{job}` without counts and exits 0; `ticket test wait JOB` prints the
 *   same result shape;
 * - Runner option `testWaitMs`: the foreground wait (default about 25 min);
 * - the job frame to the executor: an object (anywhere in the frame) with
 *   `commit` (40 hex), `kind` and the grant as `authorization` (`JOB_GRANT`);
 * - a refused job reaches the session as a failed `ticket test` whose
 *   output says refused;
 * - the temp worktree is a worktree of the executor's clone of the repo.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	type Repo,
	type RunnerId,
	type SigningKey,
	signAuthorization,
	type Ticket,
} from "@fox/shared";
import type { WebSocketServer } from "ws";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, ownerHeaders } from "./fixtures/access.ts";
import type { FinishWorld } from "./fixtures/finish-world.ts";
import { startHub } from "./fixtures/hub.ts";
import { runningOn, sessionInitLine, worktreeOf } from "./fixtures/reassign.ts";
import { git, runnerCli, sleep, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const REL = "work/fox";
const repos: Repo[] = [{ name: "fox", path: REL }];

/** The job frame's grant field (assumed: the name the ticket stores it under). */
const JOB_GRANT = "authorization";
/** The foreground wait the tests give the session's runner, unless a test shortens it. */
const WAIT_MS = 60_000;

const runnerHeaders = async () => ({
	"Cf-Access-Jwt-Assertion": await jwt(
		{ common_name: "runner.access" },
		"aud-runner",
	),
});

let tmp: string;
let deviceKey: SigningKey;
let n = 0;

/** What the hub sends Lab, and a hook that may rewrite it on the way. */
interface Proxy {
	url: string;
	seen: Record<string, unknown>[];
	rewrite?: (f: Record<string, unknown>) => Record<string, unknown> | undefined;
	close(): void;
}

type JobWorld = FinishWorld & { marker: string; proxy: Proxy };
let world: JobWorld | undefined;

/**
 * A WebSocket proxy to `target`: Lab dials this instead of the hub. The
 * Access header is passed on; each hub frame is noted and may be rewritten.
 */
async function wsProxy(target: string): Promise<Proxy> {
	const { WebSocketServer, WebSocket } = await import("ws");
	const wss: WebSocketServer = new WebSocketServer({
		host: "127.0.0.1",
		port: 0,
	});
	await new Promise((r) => wss.once("listening", r));
	const p: Proxy = {
		url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
		seen: [],
		close: () => {
			for (const c of wss.clients) c.terminate();
			wss.close();
		},
	};
	wss.on("connection", (down, req) => {
		const jwtHeader = req.headers["cf-access-jwt-assertion"];
		const up = new WebSocket(target, {
			headers: jwtHeader
				? { "Cf-Access-Jwt-Assertion": String(jwtHeader) }
				: {},
		});
		const queue: string[] = [];
		up.on("open", () => {
			for (const q of queue.splice(0)) up.send(q);
		});
		down.on("message", (d) => {
			const s = String(d);
			if (up.readyState === WebSocket.OPEN) up.send(s);
			else queue.push(s);
		});
		up.on("message", (d) => {
			const s = String(d);
			const f = JSON.parse(s) as Record<string, unknown>;
			p.seen.push(f);
			const out = p.rewrite?.(f);
			down.send(out ? JSON.stringify(out) : s);
		});
		up.on("close", () => down.close());
		down.on("close", () => up.terminate());
		up.on("error", () => down.terminate());
		down.on("error", () => up.terminate());
	});
	return p;
}

/** The fake e2e suite's one file. */
const E2E_FILE = "fake.e2e.ts";
const E2E = ["test", "e2e", "--file", E2E_FILE];

/** The fake suite `kind`: notes start and end in `marker`, sleeps slow.txt, fails if fail.txt is 1. */
const fakeSuite = (marker: string, kind: string) => `#!/usr/bin/env bash
if [[ \${1:-} == --list ]]; then echo ${E2E_FILE}; exit 0; fi
common=$(git rev-parse --path-format=absolute --git-common-dir)
head=$(git rev-parse HEAD)
note() { echo "$1 ${kind} $(date +%s%3N) $PWD $common $head $(cat a.txt) $(cat b.txt)" >> ${JSON.stringify(marker)}; }
note start
sleep "$(cat slow.txt)"
note end
echo "TAP version 13"
if [[ $(cat fail.txt) == 1 ]]; then
	echo "not ok 1 - fake ${kind}"
	echo "1..1"
	echo "# pass 0"
	echo "# fail 1"
	exit 1
fi
echo "ok 1 - fake ${kind}"
echo "1..1"
echo "# pass 1"
echo "# fail 0"
`;

/** A hub on `<dir>/hub.db` with NOVA and Lab approved (ids `nova`, `lab`), dirs and clones made. */
async function jobWorld(): Promise<JobWorld> {
	const dir = join(tmp, `w${++n}`);
	const marker = join(dir, "marker.log");
	const work = join(dir, "seed");
	await mkdir(join(work, ".fox"), { recursive: true });
	git(work, "init", "-q", "-b", "main");
	const files: Record<string, string> = {
		"a.txt": "a0\n",
		"b.txt": "b0\n",
		"slow.txt": "0\n",
		"fail.txt": "0\n",
		[E2E_FILE]: "\n",
		".fox/test-unit": fakeSuite(marker, "unit"),
		".fox/test-e2e": fakeSuite(marker, "e2e"),
	};
	for (const [f, body] of Object.entries(files))
		await writeFile(join(work, f), body);
	git(work, "add", ".");
	git(work, "commit", "-qm", "init");
	const up = join(dir, "up.git");
	execFileSync("git", ["clone", "-q", "--bare", work, up]);
	const runners = new RunnerStore(join(dir, "hub.db"));
	const tickets = new TicketStore(join(dir, "hub.db"), undefined, repos);
	const w = {
		dir,
		up,
		marker,
		tickets,
		runners,
		paths: {},
		homes: {},
		clones: {},
		live: {},
		logs: {},
		ops: [],
	} as unknown as JobWorld;
	for (const [id, name] of [
		["nova", "NOVA"],
		["lab", "Lab"],
	]) {
		const p = {
			configDir: join(dir, `${id}-config`),
			stateDir: join(dir, id),
		};
		await mkdir(p.configDir, { recursive: true, mode: 0o700 });
		await mkdir(p.stateDir, { recursive: true, mode: 0o700 });
		await writeFile(
			join(p.configDir, "devices.json"),
			JSON.stringify([
				{
					kid: deviceKey.kid,
					pub: deviceKey.pub,
					name: "phone",
					pairedAt: "x",
				},
			]),
			{ mode: 0o600 },
		);
		const home = join(dir, `${id}-home`);
		const clone = join(home, REL);
		await mkdir(join(home, "work"), { recursive: true });
		execFileSync("git", ["clone", "-q", "-o", "fox-sync", up, clone]);
		git(clone, "config", "user.email", "t@example.invalid");
		git(clone, "config", "user.name", "t");
		w.paths[id] = p;
		w.homes[id] = home;
		w.clones[id] = clone;
		w.logs[id] = [];
		runners.add((await loadOrCreateRunnerKey(p.configDir)).pub, name, id);
	}
	runners.setOrder(["nova", "lab"]);
	const hub = await startHub({
		tickets,
		runners,
		repos,
		scheduleMs: 100,
		offlineGraceMs: 0,
	});
	w.http = hub.http;
	w.relay = hub.relay;
	w.proxy = await wsProxy(`${hub.base}/runner/ws`);
	w.close = async () => {
		for (const r of Object.values(w.live)) await r?.stop();
		w.live = {};
		w.proxy.close();
		hub.made.close();
		hub.server.close();
	};
	world = w;
	return w;
}

/** Starts runner `id` (Lab through the proxy) and waits until the hub has it reported. */
async function bringUp(
	w: JobWorld,
	id: RunnerId,
	o: Record<string, unknown> = {},
) {
	const r = new Runner({
		paths: w.paths[id],
		repos,
		home: w.homes[id],
		hubUrl:
			id === "lab"
				? w.proxy.url
				: `${w.http.replace(/^http:/, "ws:")}/runner/ws`,
		hubHeaders: runnerHeaders,
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: (m: string) => {
			w.logs[id].push(m);
			if (process.env.FOX_E2E_LOG) console.error(`[${id}] ${m}`);
		},
		selfCheckIntervalMs: 150,
		quotaProbeIdleMs: 3_600_000,
		testWaitMs: WAIT_MS,
		...o,
	} as unknown as ConstructorParameters<typeof Runner>[0]);
	await r.start();
	w.live[id] = r;
	await waitFor(
		() => w.relay.runnerState(id).autoStart !== undefined,
		`${id} online and reported`,
	);
	return r;
}

/** The owner sets runner `id`'s capabilities (FOX-121's API, FOX-122's two new ones). */
async function putCaps(
	w: JobWorld,
	id: RunnerId,
	caps: Record<string, boolean>,
) {
	const res = await fetch(`${w.http}/admin/api/runners/${id}/caps`, {
		method: "PUT",
		headers: {
			...(await ownerHeaders()),
			"X-Fox": "1",
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ caps }),
	});
	const text = await res.text();
	assert.equal(res.status, 200, `PUT /admin/api/runners/${id}/caps: ${text}`);
	const got = (JSON.parse(text) as { caps: Record<string, boolean> }).caps;
	for (const [k, v] of Object.entries(caps))
		assert.equal(got[k], v, `${id}'s ${k} is ${v}: ${text}`);
}

/** A ready ticket on the listed repo, approved by the device. */
async function readyTicket(w: JobWorld, title: string) {
	const id = w.tickets.create(
		{ title, repo: "fox", story: `${title}.`, acceptance: ["do it"] },
		"user",
	).id;
	w.tickets.setStatusByUser(
		id,
		"ready",
		undefined,
		await signAuthorization(deviceKey, w.tickets.get(id) as Ticket),
	);
	return id;
}

/** A ticket's session on `role`: its id, worktree and FOX_ env. */
async function ticketSession(w: JobWorld, role: RunnerId, title: string) {
	const id = await readyTicket(w, title);
	const sid = await runningOn(w, id, role);
	const env = (await sessionInitLine(w, role, sid)).foxEnv;
	const wt = worktreeOf(w, role, sid);
	await waitFor(() => existsSync(join(wt, "a.txt")), `worktree of ${sid}`);
	return { id, sid, env, wt };
}

interface CliOut {
	code: number | null;
	text: string;
	res?: Record<string, unknown>;
}
/** `fox-runner ticket …` as the session runs it; `res` is its JSON output, if any. */
async function ticketCli(env: Record<string, string>, args: string[]) {
	const r = await runnerCli(env, ["ticket", ...args]);
	const out: CliOut = { code: r.code, text: `${r.stdout}\n${r.stderr}` };
	try {
		out.res = JSON.parse(r.stdout) as Record<string, unknown>;
	} catch {}
	return out;
}
/** A finished `ticket test` (or `test wait`) result: exit 0 and counts. */
function finished(o: CliOut) {
	assert.ok(o.res, `JSON result: ${o.text}`);
	assert.equal(typeof o.res.pass, "number", `a finished run: ${o.text}`);
	assert.equal(typeof o.res.job, "string", `the job id: ${o.text}`);
	return o.res;
}

/** One line of the fake suites' marker. */
interface Ran {
	ev: "start" | "end";
	kind: string;
	at: number;
	pwd: string;
	common: string;
	head: string;
	a: string;
	b: string;
}
async function runs(w: JobWorld): Promise<Ran[]> {
	return (await readFile(w.marker, "utf8").catch(() => ""))
		.split("\n")
		.filter(Boolean)
		.map((l) => {
			const [ev, kind, at, pwd, common, head, a, b] = l.split(" ");
			return {
				ev,
				kind,
				at: Number(at),
				pwd,
				common,
				head,
				a,
				b,
			} as Ran;
		});
}
/** The runner whose home or state dir a run's cwd or git dir is under. */
function ranIn(w: JobWorld, r: Ran): string | undefined {
	return Object.keys(w.homes).find((id) =>
		[w.homes[id], w.paths[id].stateDir].some(
			(p) => r.pwd.startsWith(`${p}/`) || r.common.startsWith(`${p}/`),
		),
	);
}

/** The worktrees of `clone` other than the clone itself. */
const extraWorktrees = (clone: string) =>
	git(clone, "worktree", "list", "--porcelain")
		.split("\n")
		.filter((l) => l.startsWith("worktree "))
		.map((l) => l.slice("worktree ".length))
		.filter((p) => p !== clone);
/** The temp refs on fox-sync. */
const testRefs = (w: JobWorld) =>
	git(w.up, "for-each-ref", "--format=%(refname)", "refs/fox/test/");

/** The job object inside a hub frame (assumed: has a 40-hex `commit` and a `kind`). */
function jobIn(f: unknown): Record<string, unknown> | undefined {
	if (!f || typeof f !== "object") return undefined;
	const o = f as Record<string, unknown>;
	if (
		typeof o.commit === "string" &&
		/^[0-9a-f]{40}$/.test(o.commit) &&
		(o.kind === "unit" || o.kind === "e2e")
	)
		return o;
	for (const v of Object.values(o)) {
		const j = jobIn(v);
		if (j) return j;
	}
	return undefined;
}

/** Whether `clone` has the object `sha`. */
const hasObject = (clone: string, sha: string) => {
	try {
		git(clone, "cat-file", "-e", `${sha}^{commit}`);
		return true;
	} catch {
		return false;
	}
};

/** A refused job as the session sees it: a failed ticket test that says refused. */
function refused(o: CliOut, what: string) {
	assert.ok(
		o.code !== 0 || o.res?.ok === false,
		`${what}: ticket test failed: ${o.text}`,
	);
	assert.match(o.text, /refus/i, `${what}: says refused`);
	assert.equal(o.res?.pass, undefined, `${what}: no counts: ${o.text}`);
}

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-test-jobs-"));
	deviceKey = await generateSigningKey();
});
afterEach(async () => {
	await world?.close();
	world = undefined;
});

describe("ticket test as a hub-scheduled job on a capable runner (FOX-122)", () => {
	test("NOVA without test-e2e, Lab with a free slot: a NOVA session's ticket test e2e runs on Lab, its result comes back to the session and says it ran on Lab [FOX-122 AC1]", async () => {
		const w = await jobWorld();
		w.relay.setLimits({ nova: 1, lab: 1 });
		await putCaps(w, "nova", { "test-e2e": false });
		await bringUp(w, "nova");
		const s = await ticketSession(w, "nova", "FOX-122 AC1");
		await bringUp(w, "lab");
		const out = await ticketCli(s.env, E2E);
		assert.equal(out.code, 0, out.text);
		const res = finished(out);
		assert.equal(res.ok, true, out.text);
		assert.equal(res.pass, 1);
		assert.equal(res.fail, 0);
		assert.match(String(res.ranOn), /^lab$/i, `ran on Lab: ${out.text}`);
		const r = await runs(w);
		assert.ok(r.length > 0, "the suite ran");
		for (const x of r)
			assert.equal(ranIn(w, x), "lab", `ran on Lab: ${JSON.stringify(x)}`);
	});

	test("uncommitted and staged changes in the session's worktree: the job runs that state, and the session's worktree, index and HEAD are left as they were [FOX-122 AC2]", async () => {
		const w = await jobWorld();
		w.relay.setLimits({ nova: 1, lab: 1 });
		await putCaps(w, "nova", { "test-e2e": false });
		await bringUp(w, "nova");
		const s = await ticketSession(w, "nova", "FOX-122 AC2");
		await bringUp(w, "lab");
		await writeFile(join(s.wt, "a.txt"), "a-dirty\n");
		await writeFile(join(s.wt, "b.txt"), "b-staged\n");
		git(s.wt, "add", "b.txt");
		const before = {
			status: git(s.wt, "status", "--porcelain"),
			index: git(s.wt, "ls-files", "--stage"),
			head: git(s.wt, "rev-parse", "HEAD"),
			stash: git(s.wt, "stash", "list"),
			a: await readFile(join(s.wt, "a.txt"), "utf8"),
			b: await readFile(join(s.wt, "b.txt"), "utf8"),
		};
		const out = await ticketCli(s.env, E2E);
		assert.equal(out.code, 0, out.text);
		const res = finished(out);
		assert.match(String(res.ranOn), /^lab$/i, out.text);
		const start = (await runs(w)).find((x) => x.ev === "start");
		assert.ok(start, "the suite ran");
		assert.equal(ranIn(w, start), "lab");
		assert.equal(start.a, "a-dirty", "the unstaged change was in the job");
		assert.equal(start.b, "b-staged", "the staged change was in the job");
		assert.notEqual(start.head, before.head, "a commit of its own, not HEAD");
		assert.deepEqual(
			{
				status: git(s.wt, "status", "--porcelain"),
				index: git(s.wt, "ls-files", "--stage"),
				head: git(s.wt, "rev-parse", "HEAD"),
				stash: git(s.wt, "stash", "list"),
				a: await readFile(join(s.wt, "a.txt"), "utf8"),
				b: await readFile(join(s.wt, "b.txt"), "utf8"),
			},
			before,
			"the session's worktree and index are untouched",
		);
	});

	test("a job sent to Lab without a grant, with a grant whose signature is wrong, or with another ticket's grant: Lab refuses it, fetches nothing and runs no test [FOX-122 AC3]", async () => {
		const w = await jobWorld();
		w.relay.setLimits({ nova: 1, lab: 1 });
		await putCaps(w, "nova", { "test-e2e": false });
		await putCaps(w, "lab", { tickets: false });
		await bringUp(w, "nova");
		const s = await ticketSession(w, "nova", "FOX-122 AC3");
		// Another ticket's real grant (it stays ready: NOVA is full, Lab takes no tickets).
		const other = await readyTicket(w, "FOX-122 AC3 other");
		const otherGrant = (w.tickets.get(other) as Ticket).authorization;
		assert.ok(otherGrant, "the other ticket has a grant");
		await bringUp(w, "lab");
		const cases: [string, (j: Record<string, unknown>) => void][] = [
			[
				"no grant",
				(j) => {
					delete j[JOB_GRANT];
				},
			],
			[
				"a wrong signature",
				(j) => {
					const g = structuredClone(j[JOB_GRANT]) as { sig: string };
					const i = Math.floor(g.sig.length / 2);
					g.sig =
						g.sig.slice(0, i) +
						(g.sig[i] === "A" ? "B" : "A") +
						g.sig.slice(i + 1);
					j[JOB_GRANT] = g;
				},
			],
			[
				"another ticket's grant",
				(j) => {
					j[JOB_GRANT] = structuredClone(otherGrant);
				},
			],
		];
		for (const [i, [what, change]] of cases.entries()) {
			let commit: string | undefined;
			w.proxy.rewrite = (f) => {
				const j = jobIn(f);
				if (!j) return undefined;
				const copy = structuredClone(f);
				const jc = jobIn(copy) as Record<string, unknown>;
				commit = String(jc.commit);
				assert.ok(jc[JOB_GRANT], `${what}: the hub sent the ticket's grant`);
				change(jc);
				return copy;
			};
			await writeFile(join(s.wt, "a.txt"), `a-ac3-${i}\n`);
			const out = await ticketCli(s.env, E2E);
			assert.ok(commit, `${what}: a job frame reached Lab`);
			refused(out, what);
			assert.deepEqual(await runs(w), [], `${what}: no test ran anywhere`);
			assert.equal(
				hasObject(w.clones.lab, commit),
				false,
				`${what}: Lab did not fetch the job's commit`,
			);
			assert.equal(
				git(w.clones.lab, "for-each-ref", "refs/fox/test/"),
				"",
				`${what}: Lab fetched no test ref`,
			);
			assert.deepEqual(
				extraWorktrees(w.clones.lab),
				[],
				`${what}: no temp worktree on Lab`,
			);
		}
	});

	test("a job sent to Lab whose commit differs from refs/fox/test/<job> on fox-sync: Lab refuses it and runs no test [FOX-122 AC4]", async () => {
		const w = await jobWorld();
		w.relay.setLimits({ nova: 1, lab: 1 });
		await putCaps(w, "nova", { "test-e2e": false });
		await bringUp(w, "nova");
		const s = await ticketSession(w, "nova", "FOX-122 AC4");
		await bringUp(w, "lab");
		// Main's commit: one Lab already has, not the job's.
		const main = git(w.up, "rev-parse", "main");
		let real: string | undefined;
		w.proxy.rewrite = (f) => {
			if (!jobIn(f)) return undefined;
			const copy = structuredClone(f);
			const j = jobIn(copy) as Record<string, unknown>;
			real = String(j.commit);
			j.commit = main;
			return copy;
		};
		await writeFile(join(s.wt, "a.txt"), "a-ac4\n");
		const out = await ticketCli(s.env, E2E);
		assert.ok(real, "a job frame reached Lab");
		assert.notEqual(real, main);
		refused(out, "a swapped commit");
		assert.deepEqual(await runs(w), [], "no test ran anywhere");
		assert.deepEqual(extraWorktrees(w.clones.lab), [], "no temp worktree");
	});

	test("test concurrency 1 per runner, every ticket slot full: two sessions' test jobs both run on Lab, one at a time, and a running job takes no ticket slot [FOX-122 AC5]", async () => {
		const w = await jobWorld();
		w.relay.setLimits({ nova: 1, lab: 1 });
		await putCaps(w, "nova", { "test-e2e": false });
		await bringUp(w, "nova");
		const a = await ticketSession(w, "nova", "FOX-122 AC5 on NOVA");
		await bringUp(w, "lab");
		const b = await ticketSession(w, "lab", "FOX-122 AC5 on Lab");
		// Both ticket slots are full now.
		for (const s of [a, b]) await writeFile(join(s.wt, "slow.txt"), "3\n");
		const both = Promise.all([ticketCli(a.env, E2E), ticketCli(b.env, E2E)]);
		// While a job runs on Lab, Lab gets a second ticket slot: a ready
		// ticket takes it (the running job does not count as a ticket).
		await waitFor(
			async () => (await runs(w)).some((x) => x.ev === "start"),
			"a test job started",
		);
		const third = await readyTicket(w, "FOX-122 AC5 third");
		w.relay.setLimits({ nova: 1, lab: 2 });
		await runningOn(w, third, "lab");
		const startedWhile = await runs(w);
		assert.equal(
			startedWhile.filter((x) => x.ev === "end").length < 2,
			true,
			"the third ticket started while a job still ran",
		);
		const outs = await both;
		for (const o of outs) {
			assert.equal(o.code, 0, o.text);
			assert.match(String(finished(o).ranOn), /^lab$/i, o.text);
		}
		const r = await runs(w);
		assert.equal(
			r.length,
			4,
			`two jobs, start and end each: ${JSON.stringify(r)}`,
		);
		for (const x of r) assert.equal(ranIn(w, x), "lab");
		const spans = [...new Set(r.map((x) => x.head))].map((h) => {
			const of = r.filter((x) => x.head === h);
			return {
				from: (of.find((x) => x.ev === "start") as Ran).at,
				to: (of.find((x) => x.ev === "end") as Ran).at,
			};
		});
		assert.equal(spans.length, 2, "two jobs, two commits");
		spans.sort((x, y) => x.from - y.from);
		assert.ok(
			spans[1].from >= spans[0].to,
			`at most one job at a time on Lab: ${JSON.stringify(spans)}`,
		);
	});

	test("a job past the foreground wait: ticket test reports its job id, ticket test wait JOB gets that job's result, and the job ran once [FOX-122 AC6]", async () => {
		const w = await jobWorld();
		w.relay.setLimits({ nova: 1, lab: 1 });
		await putCaps(w, "nova", { "test-e2e": false });
		await bringUp(w, "nova", { testWaitMs: 1500 });
		const s = await ticketSession(w, "nova", "FOX-122 AC6");
		await bringUp(w, "lab");
		await writeFile(join(s.wt, "slow.txt"), "5\n");
		const t0 = Date.now();
		const first = await ticketCli(s.env, E2E);
		assert.ok(Date.now() - t0 < 4500, "back at the foreground wait");
		assert.equal(first.code, 0, first.text);
		const job = first.res?.job;
		assert.equal(typeof job, "string", `the job id: ${first.text}`);
		assert.equal(first.res?.pass, undefined, `no result yet: ${first.text}`);
		const out = await ticketCli(s.env, ["test", "wait", String(job)]);
		assert.equal(out.code, 0, out.text);
		const res = finished(out);
		assert.equal(res.job, job, "the same job");
		assert.equal(res.ok, true);
		assert.equal(res.pass, 1);
		assert.match(String(res.ranOn), /^lab$/i, out.text);
		await sleep(500);
		const starts = (await runs(w)).filter((x) => x.ev === "start");
		assert.equal(starts.length, 1, `ran once: ${JSON.stringify(starts)}`);
	});

	test("a finished job, passing (unit) or failing (e2e): once its result is back, refs/fox/test/<job> is gone from fox-sync and Lab's temp worktree is gone [FOX-122 AC7]", async () => {
		const w = await jobWorld();
		w.relay.setLimits({ nova: 1, lab: 1 });
		await putCaps(w, "nova", { "test-unit": false, "test-e2e": false });
		await bringUp(w, "nova");
		const s = await ticketSession(w, "nova", "FOX-122 AC7");
		await bringUp(w, "lab");
		for (const [kind, fail] of [
			["unit", "0"],
			["e2e", "1"],
		]) {
			await writeFile(join(s.wt, "fail.txt"), `${fail}\n`);
			const out = await ticketCli(s.env, kind === "e2e" ? E2E : ["test", kind]);
			const res = finished(out);
			assert.equal(res.ok, fail === "0", `${kind}: ${out.text}`);
			assert.match(String(res.ranOn), /^lab$/i, out.text);
			const ran = (await runs(w)).filter(
				(x) => x.kind === kind && x.ev === "start",
			);
			assert.equal(ran.length, 1, `${kind} ran once`);
			assert.equal(ranIn(w, ran[0]), "lab");
			assert.equal(testRefs(w), "", `${kind}: no test ref left on fox-sync`);
			assert.deepEqual(
				extraWorktrees(w.clones.lab),
				[],
				`${kind}: no temp worktree left in Lab's clone`,
			);
			assert.equal(
				existsSync(ran[0].pwd),
				false,
				`${kind}: the temp worktree dir is gone`,
			);
		}
	});
});
