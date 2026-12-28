/**
 * FOX-68 end to end: any runner finishes the tickets it ran: 驗收 (squash,
 * push the base to fox-sync, delete the branch, deploy), merge checks,
 * conflict returns, and following the hub's version. Each test starts its
 * own hub with a NOVA and a Rho runner, each with its own home; the repo list
 * is one entry `work/fox`, cloned under both homes from one bare
 * canonical copy (`fox-sync`) the test owns (`fixtures/finish-world.ts`).
 * Deploy steps run the repo's real scripts with stubs for ssh, sudo,
 * systemctl and npm on PATH, in a temp home. The browser parts run in
 * headless Chromium.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
	chmod,
	copyFile,
	lstat,
	mkdir,
	readdir,
	readFile,
	symlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { RunnerId } from "@fox/shared";
import type { Page } from "playwright";
import { controlSocket } from "../src/paths.ts";
import { serveOptions } from "../src/serve-options.ts";
import { ticketCall } from "../src/worker-cli.ts";
import { ownerHeaders } from "./fixtures/access.ts";
import { closeBrowser, openAdmin, pairInPage } from "./fixtures/browser.ts";
import {
	finishAppClone as appClone,
	finishDevice as deviceOf,
	finishDone as done,
	finishHubHost,
	finishSeedDeploy,
	finishSetup,
	finishTeardown,
	finishWithEnv,
	finishWorld as freshWorld,
	finishHandIn as handedIn,
	finishHolds as holds,
	finishHubRestart as hubRestart,
	finishMoveMain as moveMain,
	finishTicket as must,
	finishReady as readyTicket,
	finishUpMain as upMain,
	finishRunner as upRunner,
	type FinishWorld as World,
} from "./fixtures/finish-world.ts";
import { button, openTicket, ticketDetail } from "./fixtures/tickets-ui.ts";
import { git, sleep, waitFor } from "./fixtures/util.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** The first line of a session's out.jsonl (the fake claude's init). */
async function initOf(w: World, role: RunnerId, sid: string) {
	return waitFor(async () => {
		const out = await readFile(
			join(w.paths[role].stateDir, "sessions", sid, "out.jsonl"),
			"utf8",
		).catch(() => "");
		if (!out) return undefined;
		return JSON.parse(out.split("\n")[0]) as {
			foxEnv: Record<string, string>;
		};
	}, `init line of ${sid}`);
}
const outOf = (w: World, role: RunnerId, sid: string) =>
	readFile(
		join(w.paths[role].stateDir, "sessions", sid, "out.jsonl"),
		"utf8",
	).catch(() => "");
const sessionsOn = async (w: World, role: RunnerId) =>
	(await readdir(join(w.paths[role].stateDir, "sessions")).catch(() => []))
		.length;
/** Whether the session's last turn has its result (nothing in flight). */
async function idle(w: World, role: RunnerId, sid: string) {
	await waitFor(async () => {
		const lines = (await outOf(w, role, sid))
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l) as { type?: string });
		const lastUser = lines.findLastIndex((l) => l.type === "user");
		return lines.findIndex((l, i) => i > lastUser && l.type === "result") > 0;
	}, `the last turn of ${sid}`);
}

/**
 * A ticket the scheduler started on `role` (a real fake-claude session in a
 * worktree there), with one commit writing `file`, handed in through the
 * session's own `ticket status review` (pushed to fox-sync by the runner).
 */
async function sessionHandIn(
	w: World,
	role: RunnerId,
	title: string,
	file: string,
	text: string,
) {
	const id = await readyTicket(w, title);
	const t = await waitFor(() => {
		const x = must(w, id);
		return x.status === "running" && x.ranOn === role && x.sessions.at(-1);
	}, `ticket ${id} running on ${role}`);
	const sid = t as string;
	const token = (await initOf(w, role, sid)).foxEnv.FOX_SESSION_TOKEN;
	await idle(w, role, sid);
	const wt = join(w.paths[role].stateDir, "worktrees", sid);
	await writeFile(join(wt, file), text);
	git(wt, "add", ".");
	git(wt, "commit", "-qm", `${title}: ${file}`);
	await ticketCall(controlSocket(w.paths[role]), token, "status", {
		status: "review",
	});
	assert.equal(must(w, id).status, "review");
	return { id, sid, head: git(wt, "rev-parse", "HEAD") };
}

const upBranches = (w: World) =>
	git(w.up, "for-each-ref", "--format=%(refname:short)", "refs/heads");
const trailersOnUp = (w: World) =>
	git(w.up, "log", "main", "--format=%(trailers:key=Fox-Ticket,valueonly)")
		.split("\n")
		.filter(Boolean)
		.map(Number);

/** A page on the world's hub, paired with its NOVA runner. */
async function novaPage(w: World): Promise<Page> {
	const a = await openAdmin(w.http, ownerHeaders);
	await pairInPage(a.page, controlSocket(w.paths.nova), "Playwright");
	await a.page.locator("nav.tabs").waitFor({ state: "visible" });
	return a.page;
}

before(async () => {
	await finishSetup("fox-e2e-finish-", { web: true });
});

afterEach(finishTeardown);

after(async () => {
	await closeBrowser();
});

describe("any runner finishes its own tickets (FOX-68)", () => {
	test("a Rho ticket handed in on fox-sync: the Rho squashes it into its clone's main, pushes main to fox-sync, deletes the branch; done [FOX-68 AC1]", async () => {
		const w = await freshWorld();
		await upRunner(w, "rho");
		const d = await deviceOf(w);
		const novaBefore = git(w.clones.nova, "rev-parse", "HEAD");
		const h = await handedIn(w, "rho", "Rho 的工單", "rho.txt", "rho\n");
		await d.accept(must(w, h.id));
		await done(w, h.id);
		const main = upMain(w);
		assert.equal(git(w.clones.rho, "rev-parse", "HEAD"), main, "Rho pushed");
		assert.match(
			git(w.up, "log", "-1", "--format=%B", "main"),
			new RegExp(`Fox-Head: ${h.head}`),
		);
		assert.ok(!upBranches(w).includes(h.branch), "branch deleted");
		assert.equal(
			git(w.clones.nova, "rev-parse", "HEAD"),
			novaBefore,
			"NOVA's clone untouched",
		);
		assert.ok(
			w.ops.some((o) => o.op === "accept" && o.from === "rho"),
			"reported by the Rho",
		);
		assert.ok(!w.ops.some((o) => o.op === "accept" && o.from === "nova"));
	});

	test("the ranOn runner offline: 驗收 is off and says why; once it is online 驗收 works [FOX-68 AC2]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		const page = await novaPage(w);
		// The owner copies devices.json to the Rho (it trusts the same browsers).
		await copyFile(
			join(w.paths.nova.configDir, "devices.json"),
			join(w.paths.rho.configDir, "devices.json"),
		);
		const h = await handedIn(w, "rho", "等 Rho", "wait.txt", "w\n");
		await openTicket(page, h.id);
		const detail = ticketDetail(page);
		const go = button(detail, "Accept (merge + deploy)");
		await go.waitFor();
		assert.ok(await go.isDisabled(), "off while the Rho is offline");
		await detail
			.getByText("The ticket is on Rho, which is offline: waiting for it")
			.waitFor({ timeout: 5_000 });
		await upRunner(w, "rho");
		await waitFor(async () => !(await go.isDisabled()), "on once online");
		await go.click();
		await done(w, h.id);
		assert.ok(w.ops.some((o) => o.op === "accept" && o.from === "rho"));
	});

	test("the Rho accepts a ticket of a repo with a deploy script and DEPLOY_HOST is the Rho itself: the hub checkout is at the new commit, no ssh at all, the Rho runner restarts idle into it [FOX-68 AC3]", async () => {
		const w = await freshWorld({
			seed: finishSeedDeploy,
			deploy: "deploy/deploy.sh",
		});
		// The hub's checkout on the Rho (shared with the Rho runner), as
		// deploy.sh leaves it: a clone with fox-sync, node_modules installed.
		const host = await finishHubHost(w, "rho", "DEPLOY_HOST=local\n");
		const hubDir = host.hubDir;
		const old = git(hubDir, "rev-parse", "HEAD");
		w.hubCommit = old;
		// FOX-106: deploy.sh no longer rewrites an old fox-runner-rho
		// link (moving to the one unit is the owner's step by hand).
		const units = join(w.homes.rho, ".config/systemd/user");
		await mkdir(units, { recursive: true });
		const legacy = join(units, "fox-runner-rho.service");
		await symlink(join(hubDir, "runner/deploy/fox-runner-rho.service"), legacy);
		const hostState = join(w.homes.rho, ".local/state/fox-runner");
		let restarted = 0;
		await finishWithEnv(host.env, async () => {
			const rho = await upRunner(w, "rho", {
				app: { dir: hubDir },
				onRestart: () => {
					restarted++;
				},
				restartCheckMs: 100,
			});
			const d = await deviceOf(w);
			const h = await handedIn(w, "rho", "部署", "deploy-me.txt", "x\n");
			await d.accept(must(w, h.id));
			await done(w, h.id, 60_000);
			const sha = upMain(w);
			assert.notEqual(sha, old);
			assert.equal(git(hubDir, "rev-parse", "HEAD"), sha, "hub checkout");
			const calls = await readFile(host.calls, "utf8");
			assert.match(calls, /^sudo systemctl restart fox$/m, "hub restarted");
			assert.doesNotMatch(calls, /^(ssh|scp) /m, "no ssh back to itself");
			// The old unit link is left as it was, and nothing asks that
			// runner to restart (FOX-106).
			assert.ok((await lstat(legacy)).isSymbolicLink());
			assert.ok(!existsSync(join(hostState, "restart-wanted")));
			// The hub comes back on the new commit (FOX-74: nothing in the
			// deploy restarts this runner); the Rho follows it once idle.
			w.hubCommit = sha;
			await hubRestart(w, rho, "rho");
			await waitFor(() => restarted > 0, "the Rho runner restarted");
			delete w.live.rho;
			await waitFor(() => !w.relay.runnerState("rho").online, "Rho gone");
			await upRunner(w, "rho", { app: { dir: hubDir } });
			await waitFor(
				() => w.relay.runnerCommit("rho") === sha,
				"the Rho reports the new commit",
			);
		});
	});

	test("a runner offline, or busy, while another deployed: once online (or idle) it moves its runner checkout to the hub's commit from fox-sync and restarts, then reports the hub's version [FOX-68 AC4]", async () => {
		const w = await freshWorld();
		const c1 = upMain(w);
		const c2 = await moveMain(w, "v2.txt", "2\n");
		w.hubCommit = c2;
		// Offline while the hub moved to c2: comes online, follows.
		const novaApp = await appClone(w, "nova", c1);
		let novaRestarts = 0;
		await upRunner(w, "nova", {
			app: { dir: novaApp },
			onRestart: () => {
				novaRestarts++;
			},
			restartCheckMs: 100,
		});
		await waitFor(() => novaRestarts > 0, "NOVA restarted");
		assert.equal(git(novaApp, "rev-parse", "HEAD"), c2);
		delete w.live.nova;
		await waitFor(() => !w.relay.runnerState("nova").online, "NOVA gone");
		await upRunner(w, "nova", { app: { dir: novaApp } });
		await waitFor(() => w.relay.runnerCommit("nova") === c2, "NOVA reports c2");

		// Busy: the Rho runs a turn when it learns of c2; it waits for idle.
		w.hubCommit = c1;
		const rhoApp = await appClone(w, "rho", c1);
		let rhoRestarts = 0;
		const rho = await upRunner(w, "rho", {
			app: { dir: rhoApp },
			onRestart: () => {
				rhoRestarts++;
			},
			restartCheckMs: 100,
		});
		await waitFor(() => w.relay.runnerCommit("rho") === c1, "Rho reports c1");
		const d = await deviceOf(w);
		await waitFor(() => d.usable("rho"), "the Rho's key pinned");
		const ack = await d.command(
			"session.create",
			{ cwd: w.clones.rho, prompt: "SLEEP 8000", runner: "rho" },
			undefined,
			"rho",
		);
		assert.equal(ack.ok, true, ack.error ?? "");
		const sid = (ack.result as { sessionId: string }).sessionId;
		await waitFor(
			async () => (await outOf(w, "rho", sid)).includes("SLEEP"),
			"turn running",
		);
		// The hub restarts on c2 (a deploy elsewhere): the Rho reconnects.
		w.hubCommit = c2;
		// Standing in for the hub's restart: its connection is cut (撤銷 and
		// approved again), and it dials in again.
		const pub = rho.pub;
		const res = await fetch(
			`${w.http}/admin/api/runners/${encodeURIComponent(pub)}`,
			{
				method: "DELETE",
				headers: { ...(await ownerHeaders()), "X-Fox": "1" },
			},
		);
		assert.equal(res.status, 200, await res.text());
		w.runners.add(pub, "Rho", "rho");
		await waitFor(
			() => w.logs.rho.some((l) => l.startsWith(`hub runs ${c2.slice(0, 8)}`)),
			"the Rho hears of c2",
		);
		await holds(
			() => rhoRestarts === 0 && git(rhoApp, "rev-parse", "HEAD") === c1,
			"no move while the turn runs",
			1_500,
		);
		await idle(w, "rho", sid);
		await waitFor(() => rhoRestarts > 0, "the Rho restarted once idle");
		assert.equal(git(rhoApp, "rev-parse", "HEAD"), c2);
		delete w.live.rho;
		await waitFor(() => !w.relay.runnerState("rho").online, "Rho gone");
		await upRunner(w, "rho", { app: { dir: rhoApp } });
		await waitFor(() => w.relay.runnerCommit("rho") === c2, "Rho reports c2");
	});

	test("the Rho's 驗收 pushes main: it checks every other handed-in review ticket of the repo (NOVA's too) once, from fox-sync; the conflicting one shows 會衝突 [FOX-68 AC5]", async () => {
		const w = await freshWorld();
		await upRunner(w, "rho");
		await upRunner(w, "nova");
		const d = await deviceOf(w);
		const p = await handedIn(w, "rho", "Rho 會衝突", "c.txt", "rho side\n");
		const nv = await handedIn(w, "nova", "NOVA 乾淨", "n.txt", "nova\n");
		const a = await handedIn(w, "rho", "先驗收", "c.txt", "accepted side\n");
		w.ops.length = 0;
		await d.accept(must(w, a.id));
		await done(w, a.id);
		const main = upMain(w);
		const mp = await waitFor(() => {
			const m = must(w, p.id).mergeCheck;
			return m?.baseHead === main && m;
		}, "the Rho ticket checked");
		const mn = await waitFor(() => {
			const m = must(w, nv.id).mergeCheck;
			return m?.baseHead === main && m;
		}, "the NOVA ticket checked");
		assert.deepEqual(mp.files, ["c.txt"]);
		assert.deepEqual(mn.files, []);
		await sleep(1_500);
		const checks = w.ops.filter((o) => o.op === "merge.check");
		assert.deepEqual(
			checks.map((o) => o.ticket).sort(),
			[p.id, nv.id].sort(),
			"each checked once",
		);
		assert.ok(
			checks.every((o) => o.from === "rho"),
			"by the Rho",
		);
		const page = await novaPage(w);
		await openTicket(page, p.id);
		const warn = ticketDetail(page).locator(".merge-conflict");
		await warn.waitFor();
		assert.match((await warn.textContent()) ?? "", /Conflicts[\s\S]*c\.txt/);
	});

	test("a Rho ticket's 驗收 conflicts and carries the conflict grant: back to ready, the Rho's own session gets the small-fix brief, NOVA never gets it [FOX-68 AC6]", async () => {
		const w = await freshWorld();
		await upRunner(w, "rho");
		const s = await sessionHandIn(
			w,
			"rho",
			"衝突小修",
			"f.txt",
			"ticket side\n",
		);
		await moveMain(w, "f.txt", "main side\n");
		await upRunner(w, "nova");
		const novaSessions = await sessionsOn(w, "nova");
		const d = await deviceOf(w);
		await d.accept(must(w, s.id));
		await waitFor(
			() => must(w, s.id).status === "running",
			"running again on its own",
		);
		const t = must(w, s.id);
		assert.equal(t.ranOn, "rho");
		assert.equal(t.sessions.at(-1), s.sid, "the same session");
		await waitFor(
			async () => /conflict fix only/.test(await outOf(w, "rho", s.sid)),
			"small-fix brief on the Rho",
		);
		assert.match(await outOf(w, "rho", s.sid), /git merge main/);
		assert.ok(
			w.tickets
				.events(s.id)
				.some(
					(e) =>
						e.by === "runner" &&
						/^review → ready: Accept: merge into main conflicted/.test(e.text),
				),
		);
		const usedOn = async (role: RunnerId) =>
			JSON.parse(
				await readFile(
					join(w.paths[role].stateDir, "used-auths.json"),
					"utf8",
				).catch(() => "{}"),
			) as Record<string, unknown>;
		const grant = t.authorization?.id as string;
		assert.ok(grant in (await usedOn("rho")), "spent on the Rho");
		assert.ok(!(grant in (await usedOn("nova"))), "never on NOVA");
		assert.equal(
			await sessionsOn(w, "nova"),
			novaSessions,
			"no claude on NOVA",
		);
	});

	/**
	 * A one-shot pre-push hook in `clone`: the push waits until fox-sync's
	 * main moved (another runner's 驗收 got there first), so it is refused.
	 */
	async function raceHook(w: World, clone: string) {
		const hook = join(clone, ".git/hooks/pre-push");
		const before = upMain(w);
		await writeFile(
			hook,
			`#!/usr/bin/env bash\nrm -f "$0"\nfor i in $(seq 400); do\n  [[ "$(git --git-dir=${JSON.stringify(w.up)} rev-parse main)" != ${before} ]] && exit 0\n  sleep 0.05\ndone\nexit 0\n`,
		);
		await chmod(hook, 0o755);
		return hook;
	}

	test("NOVA and the Rho accept two tickets at once: the later push is refused, the Rho drops its squash, fetches, squashes again and pushes; both are on fox-sync's main [FOX-68 AC7]", async () => {
		const w = await freshWorld();
		await upRunner(w, "rho");
		await upRunner(w, "nova");
		const d = await deviceOf(w);
		const a = await handedIn(w, "nova", "NOVA 那張", "na.txt", "n\n");
		const b = await handedIn(w, "rho", "Rho 那張", "pb.txt", "p\n");
		const hook = await raceHook(w, w.clones.rho);
		await d.accept(must(w, b.id));
		// The Rho is waiting in its push; NOVA gets there first.
		await d.accept(must(w, a.id));
		await done(w, a.id);
		await done(w, b.id);
		assert.ok(!existsSync(hook), "the race happened");
		const on = trailersOnUp(w);
		assert.ok(on.includes(a.id) && on.includes(b.id), "both on main");
		assert.equal(git(w.clones.rho, "rev-parse", "HEAD"), upMain(w));
		assert.equal(
			git(w.up, "rev-list", "--count", "--merges", "main"),
			"0",
			"no merge commit, never forced",
		);
	});

	test("the same race where the squash again conflicts: the Rho's ticket goes back to its session for the small fix [FOX-68 AC7]", async () => {
		const w = await freshWorld();
		await upRunner(w, "rho");
		const s = await sessionHandIn(w, "rho", "後推衝突", "x.txt", "rho side\n");
		await upRunner(w, "nova");
		const d = await deviceOf(w);
		const a = await handedIn(w, "nova", "先推", "x.txt", "nova side\n");
		const hook = await raceHook(w, w.clones.rho);
		await d.accept(must(w, s.id));
		await d.accept(must(w, a.id));
		await done(w, a.id);
		await waitFor(
			() => must(w, s.id).status === "running",
			"the Rho ticket back to work",
		);
		assert.ok(!existsSync(hook));
		assert.equal(must(w, s.id).sessions.at(-1), s.sid);
		await waitFor(
			async () => /conflict fix only/.test(await outOf(w, "rho", s.sid)),
			"small-fix brief",
		);
		assert.ok(!trailersOnUp(w).includes(s.id), "not on main");
		assert.equal(git(w.clones.rho, "status", "--porcelain"), "");
	});

	test("no Rho ssh: a runner without it starts and accepts tickets with no warning about it; code, tests and AGENTS.md have no ssh fetch from the Rho left [FOX-68 AC8]", async () => {
		const name = ["FOX", "RHO", "SSH"].join("_");
		const saved = process.env[name];
		delete process.env[name];
		try {
			const w = await freshWorld();
			await upRunner(w, "nova");
			await upRunner(w, "rho");
			const d = await deviceOf(w);
			const a = await handedIn(w, "nova", "N", "n8.txt", "n\n");
			const b = await handedIn(w, "rho", "P", "p8.txt", "p\n");
			await d.accept(must(w, a.id));
			await done(w, a.id);
			await d.accept(must(w, b.id));
			await done(w, b.id);
			for (const role of ["nova", "rho"] as const)
				assert.ok(
					!w.logs[role].some((l) => /ssh|SSH/.test(l)),
					`${role}: ${w.logs[role].filter((l) => /ssh/i.test(l)).join("; ")}`,
				);
		} finally {
			if (saved !== undefined) process.env[name] = saved;
		}
		const words = [
			name,
			["rho", "Ssh", "Host"].join(""),
			["rho", "Fetch", "From"].join(""),
			["NO", "RHO", "SSH"].join("_"),
			["從 Rho ", "抓分支"].join(""),
			["Rho ssh", " fetch"].join(""),
		];
		const files = execFileSync("git", ["-C", ROOT, "ls-files"], {
			encoding: "utf8",
		})
			.split("\n")
			.filter(
				(f) =>
					f &&
					!f.startsWith(".claude/refs/") &&
					!f.endsWith(".lock") &&
					!f.endsWith("package-lock.json"),
			);
		const hits: string[] = [];
		for (const f of files) {
			const text = await readFile(join(ROOT, f), "utf8").catch(() => "");
			for (const word of words)
				if (text.includes(word)) hits.push(`${f}: ${word}`);
		}
		assert.deepEqual(hits, []);
	});

	test("a new machine installed from the one runner unit and its steps, role rho set in its env: same unit, config and state dirs as NOVA; it connects, takes a ticket, accepts it and follows the hub's version [FOX-68 AC9]", async () => {
		const units = (await readdir(join(ROOT, "runner/deploy"))).filter((f) =>
			f.endsWith(".service"),
		);
		assert.deepEqual(units, ["fox-runner.service"], "one unit file");
		const unit = await readFile(
			join(ROOT, "runner/deploy/fox-runner.service"),
			"utf8",
		);
		assert.doesNotMatch(unit, /^Environment=RUNNER_/m, "nothing per machine");
		// FOX-106: no role; the steps say how to set the name hint.
		assert.doesNotMatch(unit, /RUNNER_ROLE/);
		assert.match(unit, /RUNNER_NAME=/, "the steps say how to name it");
		const tracked = execFileSync("git", ["-C", ROOT, "ls-files"], {
			encoding: "utf8",
		});
		assert.doesNotMatch(tracked, /fox-runner-rho/, "no Rho unit");

		const w = await freshWorld();
		// What serve reads on each machine: the same paths under its home.
		const opts = (home: string, name?: string) =>
			serveOptions({
				env: {
					HOME: home,
					HUB_URL: `${w.http.replace(/^http:/, "ws:")}/runner/ws`,
					CF_ACCESS_CLIENT_ID: "id",
					CF_ACCESS_CLIENT_SECRET: "secret",
					...(name && { RUNNER_NAME: name }),
				},
				home,
			});
		const nova = opts("/srv/nova-home");
		const rho = opts("/srv/rho-home", "Rho");
		assert.equal(nova.name, undefined, "the host name then");
		assert.equal(rho.name, "Rho");
		assert.equal(rho.paths.configDir, "/srv/rho-home/.config/fox-runner");
		assert.equal(rho.paths.stateDir, "/srv/rho-home/.local/state/fox-runner");
		assert.equal(nova.paths.configDir, "/srv/nova-home/.config/fox-runner");
		assert.equal(nova.paths.stateDir, "/srv/nova-home/.local/state/fox-runner");
		assert.equal(rho.app?.dir, nova.app?.dir, "runs from its runner checkout");

		// That Rho, on the test hub: takes a ticket, accepts it, follows.
		const c1 = upMain(w);
		const c2 = await moveMain(w, "v.txt", "v\n");
		w.hubCommit = c2;
		const appDir = await appClone(w, "rho", c1);
		let restarts = 0;
		await upRunner(w, "rho", {
			app: { dir: appDir },
			onRestart: () => {
				restarts++;
			},
			restartCheckMs: 100,
		});
		const d = await deviceOf(w);
		await waitFor(() => restarts > 0, "followed the hub");
		assert.equal(git(appDir, "rev-parse", "HEAD"), c2);
		delete w.live.rho;
		await waitFor(() => !w.relay.runnerState("rho").online, "Rho gone");
		await upRunner(w, "rho", { app: { dir: appDir } });
		await waitFor(() => w.relay.runnerCommit("rho") === c2, "reports c2");
		const s = await sessionHandIn(w, "rho", "新機器", "new.txt", "n\n");
		await d.accept(must(w, s.id));
		await done(w, s.id);
		assert.ok(trailersOnUp(w).includes(s.id));
	});
});
