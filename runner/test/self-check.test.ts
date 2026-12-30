import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { createConnection } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	newNonce,
	type Repo,
	type SigningKey,
	signAuthorization,
	signEnvelope,
	type Ticket,
	verifyRunnerAuth,
} from "@fox/shared";
import type { WebSocket, WebSocketServer } from "ws";
import { LEGACY_AGENT, writeAgents } from "../src/agents.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import {
	claudeProblem,
	createFor,
	repoProblem,
	selfCheck,
} from "../src/self-check.ts";
import { homeIn } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

async function waitFor<T>(
	f: () => T | undefined | false | Promise<T | undefined | false>,
	what: string,
	ms = 5000,
): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const v = await f();
		if (v) return v;
		if (Date.now() > end) throw new Error(`timed out: ${what}`);
		await new Promise((r) => setTimeout(r, 20));
	}
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let tmp: string;
before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-rho-"));
});
after(() => rm(tmp, { recursive: true, force: true }));

async function gitRepo(dir: string) {
	await mkdir(dir, { recursive: true });
	git(dir, "init", "-q", "-b", "main");
	git(dir, "config", "user.email", "t@example.invalid");
	git(dir, "config", "user.name", "t");
	await writeFile(join(dir, "a.txt"), "a\n");
	git(dir, "add", ".");
	git(dir, "commit", "-qm", "init");
}

describe("self-check", () => {
	test("claude: absolute or on PATH and executable; otherwise a reason", async () => {
		const bin = join(tmp, "bin");
		await mkdir(bin, { recursive: true });
		await writeFile(join(bin, "claude"), "#!/bin/sh\n");
		await writeFile(join(bin, "noexec"), "x");
		await chmod(join(bin, "claude"), 0o755);
		assert.equal(await claudeProblem("claude", `/nope:${bin}`), undefined);
		assert.equal(await claudeProblem(join(bin, "claude")), undefined);
		assert.equal(
			await claudeProblem("claude", "/nope"),
			"claude not found (CLAUDE_BIN=claude, not on PATH)",
		);
		assert.equal(
			await claudeProblem("/no/such/claude"),
			"claude not found (CLAUDE_BIN=/no/such/claude does not exist)",
		);
		assert.equal(
			await claudeProblem(join(bin, "noexec")),
			`claude is not executable (CLAUDE_BIN=${join(bin, "noexec")})`,
		);
		assert.equal(
			await claudeProblem(bin),
			`claude is not executable (CLAUDE_BIN=${bin})`,
		);
	});

	test("repos: each listed repo, under this runner's home, must be a git work tree with fox-sync (FOX-59)", async () => {
		const home = join(tmp, "sc-home");
		const good = join(home, "work", "good");
		const bare = join(home, "work", "bare");
		const plain = join(home, "work", "plain");
		await gitRepo(good);
		git(good, "remote", "add", "fox-sync", join(tmp, "anywhere"));
		await gitRepo(bare);
		await mkdir(plain, { recursive: true });
		assert.equal(await repoProblem(good), undefined);
		assert.equal(await repoProblem(bare), `${bare} has no fox-sync remote`);
		assert.equal(await repoProblem(plain), `${plain} is not a git repo`);
		assert.equal(
			await repoProblem(join(tmp, "nope")),
			`${join(tmp, "nope")} does not exist`,
		);
		const repos: Repo[] = [
			{ name: "good", path: "work/good" },
			{ name: "plain", path: "work/plain" },
			{ name: "missing", path: "work/missing" },
		];
		assert.deepEqual(await selfCheck(process.execPath, repos, home), {
			repos: {
				plain: `${plain} is not a git repo`,
				missing: `${join(home, "work", "missing")} does not exist`,
			},
		});
		assert.deepEqual(
			await selfCheck(process.execPath, repos.slice(0, 1), home),
			{},
		);
		assert.deepEqual(await selfCheck("/no/claude", [], home), {
			claude: "claude not found (CLAUDE_BIN=/no/claude does not exist)",
		});
	});
});

type Frame = Record<string, unknown> & { t: string };

/** A hub stand-in holding one ticket, and a Rho runner dialing it. */
async function rhoSetup(o: {
	claudeBin?: string;
	repos: Repo[];
	name: string;
	home?: string;
}) {
	const { WebSocketServer } = await import("ws");
	const wss: WebSocketServer = new WebSocketServer({
		host: "127.0.0.1",
		port: 0,
	});
	await new Promise((res) => wss.once("listening", res));
	const got: Frame[] = [];
	const state: { ticket?: Ticket } = {};
	const connected = new Promise<WebSocket>((res) =>
		wss.on("connection", (ws) => {
			let pub = "";
			let nonce = "";
			ws.on("message", async (d) => {
				const f = JSON.parse(String(d)) as Frame;
				got.push(f);
				// The hub handshake (FOX-22): challenge, check, paired as rho.
				if (f.t === "hello") {
					pub = String(f.runnerPub);
					nonce = newNonce();
					ws.send(JSON.stringify({ t: "challenge", nonce }));
				}
				if (f.t === "auth")
					ws.send(
						JSON.stringify(
							(await verifyRunnerAuth(pub, nonce, String(f.sig)))
								? { t: "auth.state", state: "paired", id: "rho", name: "Rho" }
								: { t: "auth.state", state: "pending" },
						),
					);
				if (f.t === "ticket")
					ws.send(
						JSON.stringify({
							t: "ticket.result",
							rid: f.rid,
							ok: true,
							result:
								f.op === "show"
									? { ticket: state.ticket, events: [] }
									: state.ticket,
						}),
					);
			});
			res(ws);
		}),
	);
	const dir = join(tmp, o.name);
	const paths: RunnerPaths = {
		configDir: join(dir, "config"),
		stateDir: join(dir, "state"),
	};
	const key = await generateSigningKey();
	await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
	await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
	// A runner from before FOX-177: its one claude agent.
	await writeAgents(paths.stateDir, [{ id: LEGACY_AGENT, kind: "claude" }]);
	await writeFile(
		join(paths.configDir, "devices.json"),
		JSON.stringify([
			{ kid: key.kid, pub: key.pub, name: "phone", pairedAt: "x" },
		]),
		{ mode: 0o600 },
	);
	const log: string[] = [];
	const r = new Runner({
		paths,
		repos: o.repos,
		home: o.home ?? homeIn(dir),
		hubUrl: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
		hubHeaders: () => ({}),
		claude: o.claudeBin
			? { bin: o.claudeBin }
			: { bin: process.execPath, prefixArgs: [FAKE] },
		log: (m) => log.push(m),
	});
	await r.start();
	const hub = await connected;
	await waitFor(() => got.some((f) => f.t === "status"), "runner status");
	return {
		r,
		hub,
		got,
		log,
		key,
		paths,
		state,
		raw: (f: unknown) => hub.send(JSON.stringify(f)),
		close: async () => {
			await r.stop();
			wss.close();
		},
	};
}

async function readyTicket(key: SigningKey, id: number, repo: string) {
	const now = new Date().toISOString();
	const t: Ticket = {
		id,
		title: `t${id}`,
		repo,
		story: "s",
		acceptance: [{ id: "AC1", text: "a", e2e: "pending" }],
		status: "ready",
		weight: "light",
		priority: "medium",
		decisions: [],
		followups: [],
		manualSteps: [],
		tests: {},
		sessions: [],
		createdAt: now,
		updatedAt: now,
	};
	t.authorization = await signAuthorization(key, t);
	return t;
}

describe("the Rho runner works like any other (FOX-59)", () => {
	let s: Awaited<ReturnType<typeof rhoSetup>>;
	let home: string;
	let fox: string;
	let other: string;
	const ops = (op: string) =>
		s.got.filter((f) => f.t === "ticket" && f.op === op);
	const statuses = () => s.got.filter((f) => f.t === "status");
	const sessionDirs = async () => {
		try {
			const { readdir } = await import("node:fs/promises");
			return await readdir(join(s.paths.stateDir, "sessions"));
		} catch {
			return [];
		}
	};
	const ackOf = (id: string) =>
		s.got.find(
			(f) =>
				f.t === "send" &&
				(f.env as { type: string }).type === "ack" &&
				(f.env as { body: { re: string } }).body.re === id,
		)?.env as { body: { ok: boolean; error: string } } | undefined;

	before(async () => {
		home = join(tmp, "rho-home");
		fox = join(home, "work", "fox");
		other = join(home, "work", "other-repo");
		await gitRepo(fox);
		await gitRepo(other);
		for (const d of [fox, other])
			git(d, "remote", "add", "fox-sync", join(tmp, "nowhere"));
		s = await rhoSetup({
			name: "rho",
			home,
			repos: [
				{ name: "fox", path: "work/fox" },
				{ name: "other-repo", path: "work/other-repo" },
			],
		});
	});
	after(() => s.close());

	test("status: auto-start from settings.json (on by default), env is the self-check ({} = all good), hello says its name; the hub tells it its runner id", () => {
		assert.equal(s.r.id, "rho");
		assert.equal(s.r.autoStart, true);
		const st = statuses()[0];
		assert.equal(st.autoStart, true);
		assert.deepEqual(st.env, {});
		const hello = s.got.find((f) => f.t === "hello");
		assert.equal(hello?.name, hostname(), "no RUNNER_NAME: the host name");
		assert.equal(hello?.role, undefined, "no role (FOX-106)");
	});

	test("browser commands are taken as on NOVA: auto-start pauses (and is kept), a plain session starts in the clone under its home, pairing opens a window", async () => {
		const pause = await signEnvelope(s.key, "runner.autostart", { on: false });
		s.raw({ t: "cmd", conn: "c1", env: pause });
		assert.equal((await waitFor(() => ackOf(pause.id), "ack")).body.ok, true);
		assert.equal(s.r.autoStart, false);
		assert.deepEqual(
			JSON.parse(
				await readFile(join(s.paths.stateDir, "settings.json"), "utf8"),
			),
			{ autoStart: false, retentionDays: 30 },
		);
		const resume = await signEnvelope(s.key, "runner.autostart", { on: true });
		s.raw({ t: "cmd", conn: "c1", env: resume });
		await waitFor(() => ackOf(resume.id), "ack");
		assert.equal(s.r.autoStart, true);

		const create = await signEnvelope(s.key, "session.create", {
			cwd: "work/fox",
			prompt: "hi",
		});
		s.raw({ t: "cmd", conn: "c1", env: create });
		const a = await waitFor(() => ackOf(create.id), "create ack");
		assert.equal(a.body.ok, true, a.body.error);
		const sid = (a.body as unknown as { result: { sessionId: string } }).result
			.sessionId;
		const init = await waitFor(async () => {
			const out = await readFile(
				join(s.paths.stateDir, "sessions", sid, "out.jsonl"),
				"utf8",
			).catch(() => "");
			return out && JSON.parse(out.split("\n")[0]);
		}, "init line");
		assert.equal(init.cwd, fox);

		const sock = createConnection(controlSocket(s.paths));
		let out = "";
		sock.setEncoding("utf8");
		sock.on("data", (c) => {
			out += c;
		});
		sock.write(`${JSON.stringify({ t: "pair" })}\n`);
		await waitFor(() => out.includes("waiting"), "pair window");
		sock.end();
	});

	test("a start for a repo off the list whose dir is not here: no claude, no refuse; its status reports the repo, so the hub hands it to another runner (FOX-59 review)", async () => {
		const before = (await sessionDirs()).length;
		const refuses = ops("refuse").length;
		s.state.ticket = await readyTicket(s.key, 11, "/srv/nova/other");
		s.raw({ t: "start", ticket: 11 });
		const st = await waitFor(
			() =>
				statuses().find(
					(f) =>
						(f.env as { repos?: Record<string, string> })?.repos?.[
							"/srv/nova/other"
						],
				),
			"status naming the missing repo",
		);
		assert.match(
			(st.env as { repos: Record<string, string> }).repos["/srv/nova/other"],
			/does not exist/,
		);
		await sleep(200);
		assert.equal(ops("refuse").length, refuses);
		assert.equal((await sessionDirs()).length, before);
	});

	test("a name the Rho's own list lacks stays ready (no refuse, no claude) (FOX-59 review)", async () => {
		const before = (await sessionDirs()).length;
		const refuses = ops("refuse").length;
		s.state.ticket = await readyTicket(s.key, 12, "not-on-my-list");
		s.raw({ t: "start", ticket: 12 });
		await waitFor(
			() => s.log.some((l) => l.includes("ticket FOX-12 not started here")),
			"stays ready",
		);
		assert.match(
			s.r.env?.repos?.["not-on-my-list"] ?? "",
			/not on this runner's repo list/,
		);
		assert.equal(ops("refuse").length, refuses);
		assert.equal((await sessionDirs()).length, before);
	});

	test("a listed repo (by name) starts the ticket session in a worktree of its clone under this home, no .fox scripts needed", async () => {
		git(other, "remote", "remove", "fox-sync");
		git(other, "remote", "add", "fox-sync", other);
		s.state.ticket = await readyTicket(s.key, 21, "other-repo");
		s.raw({ t: "start", ticket: 21 });
		const st = await waitFor(
			() => ops("start").find((x) => x.ticket === 21),
			"ticket start",
		);
		const sid = st.session as string;
		// The hub hears of the start first (#54), then the session is made.
		const metaPath = join(s.paths.stateDir, "sessions", sid, "meta.json");
		const meta = await waitFor(async () => {
			const m = JSON.parse(
				await readFile(metaPath, "utf8").catch(() => "null"),
			);
			return m?.worktree && m;
		}, "its meta.json");
		assert.equal(meta.worktree.repo, other, "a worktree of its clone");
		const init = await waitFor(async () => {
			const out = await readFile(
				join(s.paths.stateDir, "sessions", sid, "out.jsonl"),
				"utf8",
			).catch(() => "");
			return out && JSON.parse(out.split("\n")[0]);
		}, "init line");
		const argv = init.argv as string[];
		assert.ok(!argv.includes("--add-dir"), "no manager");
		assert.doesNotMatch(
			argv[argv.indexOf("--append-system-prompt") + 1],
			/runs on the Rho/,
		);
	});

	test("the self-check failing for that repo at start: no claude, no refuse, a new status", async () => {
		await rm(join(other, ".git"), { recursive: true, force: true });
		const refuses = ops("refuse").length;
		const starts = ops("start").length;
		const before = (await sessionDirs()).length;
		s.state.ticket = await readyTicket(s.key, 31, "other-repo");
		s.raw({ t: "start", ticket: 31 });
		const st = await waitFor(
			() =>
				statuses().find(
					(f) =>
						(f.env as { repos?: Record<string, string> })?.repos?.[
							"other-repo"
						],
				),
			"status with repo problem",
		);
		assert.equal(
			(st.env as { repos: Record<string, string> }).repos["other-repo"],
			`${other} is not a git repo`,
		);
		await sleep(200);
		assert.equal(ops("refuse").length, refuses);
		assert.equal(ops("start").length, starts);
		assert.equal((await sessionDirs()).length, before);
		assert.ok(s.log.some((l) => l.includes("ticket FOX-31 not started here")));
	});

	test("a failed pre-start sync blocks the ticket; no claude", async () => {
		const before = (await sessionDirs()).length;
		s.state.ticket = await readyTicket(s.key, 41, "fox");
		s.raw({ t: "start", ticket: 41 });
		const f = await waitFor(
			() => ops("refuse").find((x) => x.ticket === 41),
			"refuse 41",
		);
		assert.match(
			(f.args as { reason: string }).reason,
			/^Pre-start sync failed: git fetch fox-sync failed/,
		);
		assert.equal((await sessionDirs()).length, before);
	});
});

describe("Rho runner without claude", () => {
	test("status reports why, from the first frame", async () => {
		const s = await rhoSetup({
			name: "rho-noclaude",
			claudeBin: join(tmp, "no", "claude"),
			repos: [],
		});
		try {
			const st = s.got.find((f) => f.t === "status");
			assert.deepEqual(st?.env, {
				claude: `claude not found (CLAUDE_BIN=${join(tmp, "no", "claude")} does not exist)`,
			});
		} finally {
			await s.close();
		}
	});
});

test("createFor: a create signed for one runner is refused by the other; one naming none is taken by whichever runner gets it (FOX-59)", () => {
	const c = { cwd: "/x", prompt: "p", planner: true };
	assert.equal(createFor({ ...c, runner: "rho" }, "rho"), undefined);
	assert.equal(createFor({ ...c, runner: "nova" }, "nova"), undefined);
	assert.equal(createFor(c, "nova"), undefined);
	assert.equal(createFor(c, "rho"), undefined);
	assert.match(
		createFor({ ...c, runner: "rho" }, "nova") ?? "",
		/is for another runner, not this one/,
	);
	assert.match(
		createFor({ ...c, runner: "nova" }, undefined) ?? "",
		/is for another runner, not this one/,
	);
});
