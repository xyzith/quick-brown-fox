/**
 * FOX-65 end to end: the owner reassigns a ready ticket whose runner
 * (ranOn) is offline to the other runner with a signed grant naming it
 * (scope B: only while the original runner is offline). Each test starts
 * its own hub with a NOVA and a Rho runner, each with its own home, one bare
 * fox-sync cloned under both (`fixtures/finish-world.ts`); NOVA → Rho unless a
 * test says otherwise. The page's parts are in e2e-reassign-ui.test.ts.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, before, describe, test } from "node:test";
import { generateSigningKey, type Ticket } from "@fox/shared";
import { ownerHeaders } from "./fixtures/access.ts";
import {
	finishDevice as deviceOf,
	finishDone as done,
	finishSetup,
	finishTeardown,
	finishWorld as freshWorld,
	finishHandIn as handedIn,
	finishHolds as holds,
	finishMoveMain as moveMain,
	finishTicket as must,
	finishReady as readyTicket,
	finishUpMain as upMain,
	finishRunner as upRunner,
	type FinishWorld as World,
} from "./fixtures/finish-world.ts";
import {
	answerReady,
	autoStart,
	blockOn,
	handInFrom,
	hasBranch,
	postReassign,
	type ReassignedTicket,
	ranOnReady,
	reassignEvent,
	reassignGrant,
	reassignTo,
	runningOn,
	sessionDirs,
	sessionIdle,
	sessionInitLine,
	sessionOut,
	spentOn,
	stopRunner,
	worktreeOf,
} from "./fixtures/reassign.ts";
import { git, tamperTicket, waitFor } from "./fixtures/util.ts";

const id8 = (sid: string) => sid.slice(0, 8);
const near = (a: number | undefined, b: number) =>
	a !== undefined && Math.abs(a - b) < 1e-6;

/** Nothing of ticket `id` starts on the Rho, and the grant stays unspent there. */
async function rhoLeavesIt(w: World, id: number, grant: string) {
	await holds(
		async () => {
			const t = must(w, id);
			return (
				t.status === "ready" &&
				(await sessionDirs(w, "rho")).length === 0 &&
				!(await spentOn(w, "rho")).includes(grant)
			);
		},
		"the Rho does not start it",
		1500,
	);
}

/** The ticket is as it was before a refused reassign. */
function unchanged(w: World, id: number, before: Ticket) {
	const t = must(w, id) as ReassignedTicket;
	assert.equal(t.status, before.status);
	assert.equal(t.ranOn, before.ranOn);
	assert.equal(t.authorization?.id, before.authorization?.id);
	assert.equal(t.handover, undefined);
	assert.equal(reassignEvent(w, id), undefined);
}

before(() => finishSetup("fox-e2e-reassign-"));
afterEach(finishTeardown);

describe("reassigning a ready ticket to the other runner (FOX-65)", () => {
	test("a ready ticket that ran on NOVA, NOVA offline: the owner's signed reassign to the Rho moves ranOn, records the event and the handover, and the scheduler starts it on the Rho [FOX-65 AC1]", async () => {
		const w = await freshWorld();
		await upRunner(w, "rho");
		const d = await deviceOf(w);
		const { id } = await ranOnReady(w, d.key, "nova", "改派到 Rho");
		await holds(
			() => must(w, id).status === "ready",
			"it waits for NOVA meanwhile",
			500,
		);
		const r = await reassignTo(w, d.key, id, "rho");
		assert.equal(r.status, 200, r.error ?? "");
		assert.equal(r.ticket?.ranOn, "rho");
		assert.equal(
			(r.ticket?.authorization?.body as { runner?: string } | undefined)
				?.runner,
			"rho",
		);
		const sid = await runningOn(w, id, "rho");
		const t = must(w, id) as ReassignedTicket;
		assert.equal(t.handover?.from, "nova");
		assert.equal(t.handover?.to, "rho");
		assert.equal(
			reassignEvent(w, id),
			"Reassigned: NOVA → Rho (taking over from base)",
		);
		assert.ok(
			(await spentOn(w, "rho")).includes(t.authorization?.id as string),
			"the Rho spent the reassign grant",
		);
		await sessionInitLine(w, "rho", sid);
	});

	test("a reassign with no grant, a broken signature, an unknown key's signature or another ticket's grant: 400 saying why, ranOn and the grant unchanged [FOX-65 AC2]", async () => {
		const w = await freshWorld();
		await upRunner(w, "rho");
		const d = await deviceOf(w);
		const { id } = await ranOnReady(w, d.key, "nova", "壞的改派");
		const other = (await ranOnReady(w, d.key, "nova", "另一張")).id;
		const before = must(w, id);
		const none = await postReassign(w, id, {});
		assert.equal(none.status, 400, none.error ?? "");
		assert.match(none.error ?? "", /signed/);
		unchanged(w, id, before);
		const good = await reassignGrant(d.key, must(w, id), "rho");
		const broken = {
			...good,
			sig: `${good.sig[0] === "A" ? "B" : "A"}${good.sig.slice(1)}`,
		};
		const bad = await postReassign(w, id, { authorization: broken });
		assert.equal(bad.status, 400, bad.error ?? "");
		assert.ok(bad.error, "says why");
		unchanged(w, id, before);
		const stranger = await reassignGrant(
			await generateSigningKey(),
			must(w, id),
			"rho",
		);
		const unknown = await postReassign(w, id, { authorization: stranger });
		assert.equal(unknown.status, 400, unknown.error ?? "");
		assert.ok(unknown.error, "says why");
		unchanged(w, id, before);
		const elsewhere = await reassignGrant(d.key, must(w, other), "rho");
		const wrong = await postReassign(w, id, { authorization: elsewhere });
		assert.equal(wrong.status, 400, wrong.error ?? "");
		assert.match(
			wrong.error ?? "",
			new RegExp(`another ticket \\(FOX-${other}\\)`),
		);
		unchanged(w, id, before);
		assert.equal(must(w, other).ranOn, "nova");
		assert.equal((await sessionDirs(w, "rho")).length, 0);
	});

	test("the hub sends the Rho a start (or a signed 開工 reaches it) for a ticket whose ranOn is NOVA, with no reassign: the Rho refuses before spending the grant, no session, still ready [FOX-65 AC3]", async () => {
		const w = await freshWorld();
		await upRunner(w, "rho");
		const d = await deviceOf(w);
		const { id } = await ranOnReady(w, d.key, "nova", "沒改派就送 Rho");
		const grant = must(w, id).authorization?.id as string;
		// The answered blocker stays until the next start; a refuse would replace it.
		const blocker = must(w, id).blocker;
		assert.ok(w.relay.toRunner("rho", { t: "start", ticket: id }));
		await rhoLeavesIt(w, id, grant);
		await waitFor(() => d.runner("rho")?.online, "device sees the Rho");
		await d.command(
			"session.create",
			{ cwd: "work/fox", prompt: "Start.", ticket: id },
			undefined,
			"rho",
		);
		await rhoLeavesIt(w, id, grant);
		assert.equal(must(w, id).ranOn, "nova");
		assert.deepEqual(must(w, id).blocker, blocker, "not blocked (no refuse)");
		assert.ok(
			w.tickets
				.events(id)
				.some(
					(e) => e.kind === "progress" && /reassign|NOVA|nova/.test(e.text),
				),
			"the reason is on the ticket",
		);
	});

	test("a ranOn=rho ticket whose stored grant names NOVA as its runner: the Rho refuses it before spending the grant, no session, still ready [FOX-65 AC3]", async () => {
		const w = await freshWorld();
		await upRunner(w, "rho");
		const d = await deviceOf(w);
		await autoStart(w, d, "rho", false);
		const { id } = await ranOnReady(w, d.key, "rho", "授權寫 NOVA");
		const forNova = await reassignGrant(d.key, must(w, id), "nova");
		tamperTicket(join(w.dir, "hub.db"), id, (t) => {
			t.authorization = forNova;
		});
		await autoStart(w, d, "rho", true);
		assert.ok(w.relay.toRunner("rho", { t: "start", ticket: id }));
		await rhoLeavesIt(w, id, forNova.id);
		assert.equal(must(w, id).ranOn, "rho");
	});

	test("reassign refused for a ticket not ready, one with no ranOn, one holding a conflict grant, or a target that is offline; the API says why and nothing changes [FOX-65 AC4]", async () => {
		const w = await freshWorld();
		await upRunner(w, "rho");
		const d = await deviceOf(w);
		await autoStart(w, d, "rho", false);
		// Running on NOVA.
		const running = await readyTicket(w, "跑著的");
		w.tickets.start(running, "nova-run", "nova");
		let before = must(w, running);
		const a = await reassignTo(w, d.key, running, "rho");
		assert.equal(a.status, 400, a.error ?? "");
		assert.match(a.error ?? "", /Only an approved ticket/);
		unchanged(w, running, before);
		// Ready, never ran anywhere.
		const fresh = await readyTicket(w, "沒跑過");
		before = must(w, fresh);
		const b = await reassignTo(w, d.key, fresh, "rho");
		assert.equal(b.status, 400, b.error ?? "");
		assert.match(b.error ?? "", /has not run on any runner yet/);
		unchanged(w, fresh, before);
		// Ready on a conflict grant (a 驗收's conflict return).
		const h = await handedIn(w, "nova", "衝突退回", "c.txt", "c\n");
		const cg = await d.conflictGrant(must(w, h.id));
		tamperTicket(join(w.dir, "hub.db"), h.id, (t) => {
			t.status = "ready";
			t.authorization = cg as unknown as Ticket["authorization"];
		});
		before = must(w, h.id);
		const c = await reassignTo(w, d.key, h.id, "rho");
		assert.equal(c.status, 400, c.error ?? "");
		assert.match(c.error ?? "", /conflict/);
		unchanged(w, h.id, before);
		// The target offline.
		const { id } = await ranOnReady(w, d.key, "nova", "Rho 也離線");
		await stopRunner(w, "rho");
		before = must(w, id);
		const e = await reassignTo(w, d.key, id, "rho");
		assert.equal(e.status, 400, e.error ?? "");
		assert.match(e.error ?? "", /offline/);
		unchanged(w, id, before);
	});

	test("the Rho has no clone of the repo: reassign to it refused, saying it cannot run it [FOX-65 AC4]", async () => {
		const w = await freshWorld();
		await rm(w.clones.rho, { recursive: true, force: true });
		await upRunner(w, "rho");
		await waitFor(
			() => w.relay.runnerState("rho").env?.repos?.fox,
			"the Rho reports the repo missing",
		);
		const d = await deviceOf(w);
		const { id } = await ranOnReady(w, d.key, "nova", "Rho 沒有 repo");
		const before = must(w, id);
		const r = await reassignTo(w, d.key, id, "rho");
		assert.equal(r.status, 400, r.error ?? "");
		const env = w.relay.runnerState("rho").env?.repos?.fox ?? "";
		assert.ok(
			/cannot run/.test(r.error ?? "") || (r.error ?? "").includes(env),
			r.error ?? "",
		);
		unchanged(w, id, before);
	});

	test("the Rho's claude cannot run: reassign to it refused, saying why [FOX-65 AC4]", async () => {
		const w = await freshWorld();
		await upRunner(w, "rho", { claude: { bin: "/nonexistent/claude" } });
		await waitFor(
			() => w.relay.runnerState("rho").env?.claude,
			"the Rho reports its env problem",
		);
		const d = await deviceOf(w);
		const { id } = await ranOnReady(w, d.key, "nova", "Rho 環境不完整");
		const before = must(w, id);
		const r = await reassignTo(w, d.key, id, "rho");
		assert.equal(r.status, 400, r.error ?? "");
		const env = w.relay.runnerState("rho").env?.claude ?? "";
		assert.ok(
			/cannot run/.test(r.error ?? "") || (r.error ?? "").includes(env),
			r.error ?? "",
		);
		unchanged(w, id, before);
	});

	test("the repo has no fox-sync on the Rho: reassign refused, the code cannot be carried over [FOX-65 AC4]", async () => {
		const w = await freshWorld();
		git(w.clones.rho, "remote", "remove", "fox-sync");
		await upRunner(w, "rho");
		const d = await deviceOf(w);
		const { id } = await ranOnReady(w, d.key, "nova", "沒有 fox-sync");
		const before = must(w, id);
		const r = await reassignTo(w, d.key, id, "rho");
		assert.equal(r.status, 400, r.error ?? "");
		assert.match(r.error ?? "", /fox-sync|cannot run/);
		unchanged(w, id, before);
	});

	test("the scheduler gave the ticket to NOVA (pin, start hold) and NOVA's socket went down before its op start: the reassign to the Rho clears them and the Rho starts; NOVA's late op start is refused, NOVA closes the session it made, ranOn stays rho [FOX-65 AC5]", async () => {
		const w = await freshWorld();
		const nova = await upRunner(w, "nova");
		await upRunner(w, "rho");
		const d = await deviceOf(w);
		await autoStart(w, d, "nova", false);
		const { id } = await ranOnReady(w, d.key, "nova", "晚到的開工");
		// NOVA's op start for this ticket gets lost on the way.
		let dropping = true;
		let dropped = 0;
		const relay = w.relay;
		const orig = relay.runnerMessage.bind(relay);
		relay.runnerMessage = async (peer, raw) => {
			const f = JSON.parse(raw) as { t?: string; op?: string; ticket?: number };
			if (dropping && f.t === "ticket" && f.op === "start" && f.ticket === id) {
				dropped++;
				return;
			}
			return orig(peer, raw);
		};
		await autoStart(w, d, "nova", true);
		await waitFor(() => dropped > 0, "NOVA sent op start", 30_000);
		const sidNova = (await sessionDirs(w, "nova"))[0];
		assert.ok(sidNova, "NOVA made a session");
		const wtNova = worktreeOf(w, "nova", sidNova);
		// NOVA drops off the hub (its approval revoked) before op start got in.
		const res = await fetch(
			`${w.http}/admin/api/runners/${encodeURIComponent(nova.pub)}`,
			{
				method: "DELETE",
				headers: { ...(await ownerHeaders()), "X-Fox": "1" },
			},
		);
		assert.equal(res.status, 200, await res.text());
		await waitFor(() => !w.relay.runnerState("nova").online, "NOVA offline");
		dropping = false;
		assert.equal(must(w, id).status, "ready", "op start never arrived");
		const r = await reassignTo(w, d.key, id, "rho");
		assert.equal(r.status, 200, r.error ?? "");
		const sidRho = await runningOn(w, id, "rho");
		// NOVA comes back and sends its op start at last.
		await waitFor(
			async () =>
				(await w.relay.runners()).pending.some((p) => p.pub === nova.pub),
			"NOVA waits for approval",
		);
		assert.equal(w.relay.approve(nova.pub, "NOVA").id, "nova");
		await waitFor(() => w.relay.runnerState("nova").online, "NOVA back");
		await waitFor(
			() =>
				!existsSync(wtNova) && !hasBranch(w.clones.nova, `fox/${id8(sidNova)}`),
			"NOVA closed the session it made",
			60_000,
		);
		const t = must(w, id);
		assert.equal(t.ranOn, "rho");
		assert.equal(t.status, "running");
		assert.equal(t.sessions.at(-1), sidRho);
		assert.ok(!t.sessions.includes(sidNova), "the hub never took NOVA's");
	});

	test("NOVA online (paused) with the ticket's session there: reassign refused as NOVA is online; ranOn, the grant and NOVA's worktree untouched, nothing pushed [FOX-65 AC6]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		await upRunner(w, "rho");
		const d = await deviceOf(w);
		const id = await readyTicket(w, "在線不改派");
		const sid = await runningOn(w, id, "nova");
		await sessionIdle(w, "nova", sid);
		const wt = worktreeOf(w, "nova", sid);
		await writeFile(join(wt, "done.txt"), "committed\n");
		git(wt, "add", ".");
		git(wt, "commit", "-qm", "committed, not pushed");
		await writeFile(join(wt, "wip.txt"), "uncommitted\n");
		const head = git(wt, "rev-parse", "HEAD");
		const dirty = git(wt, "status", "--porcelain");
		await autoStart(w, d, "nova", false);
		blockOn(w, id, sid);
		await answerReady(w, d.key, id);
		const before = must(w, id);
		const r = await reassignTo(w, d.key, id, "rho");
		assert.equal(r.status, 400, r.error ?? "");
		assert.match(r.error ?? "", /is online/);
		unchanged(w, id, before);
		assert.equal(git(wt, "rev-parse", "HEAD"), head);
		assert.equal(git(wt, "status", "--porcelain"), dirty);
		assert.equal(
			git(w.up, "for-each-ref", "--format=%(refname:short)", "refs/heads"),
			"main",
			"nothing pushed to fox-sync",
		);
		assert.equal((await sessionDirs(w, "rho")).length, 0);
	});

	test("NOVA offline, its last hand-in on fox-sync: the Rho's new session starts at the handed-in head on its own branch, and its brief names that commit and says unpushed changes were not carried over [FOX-65 AC7]", async () => {
		const w = await freshWorld();
		const d = await deviceOf(w);
		const h = await handedIn(w, "nova", "接手交付", "n.txt", "nova\n");
		await answerReady(w, d.key, h.id);
		await upRunner(w, "rho");
		const r = await reassignTo(w, d.key, h.id, "rho");
		assert.equal(r.status, 200, r.error ?? "");
		assert.equal(r.ticket?.handover?.head, h.head);
		assert.equal(r.ticket?.handover?.branch, h.branch);
		const sid = await runningOn(w, h.id, "rho");
		const init = await sessionInitLine(w, "rho", sid);
		assert.ok(init.cwd.startsWith(worktreeOf(w, "rho", sid)), init.cwd);
		assert.equal(git(init.cwd, "rev-parse", "HEAD"), h.head);
		assert.equal(
			git(init.cwd, "rev-parse", "--abbrev-ref", "HEAD"),
			`fox/${id8(sid)}`,
		);
		assert.ok(!init.argv.includes("--resume"), "a new session");
		const out = await sessionOut(w, "rho", sid);
		assert.ok(out.includes("Takeover:"), "says it is a takeover");
		assert.ok(out.includes(h.head.slice(0, 12)), "names the start commit");
		assert.ok(
			out.includes("Unpushed changes"),
			"unpushed changes not carried over",
		);
		assert.equal(
			reassignEvent(w, h.id),
			`Reassigned: NOVA → Rho (taking over from ${h.head.slice(0, 12)})`,
		);
	});

	test("NOVA offline with no hand-in: the Rho's new session starts at fox-sync's base and its brief says so [FOX-65 AC7]", async () => {
		const w = await freshWorld();
		await upRunner(w, "rho");
		const d = await deviceOf(w);
		const { id } = await ranOnReady(w, d.key, "nova", "從 base 接手");
		const r = await reassignTo(w, d.key, id, "rho");
		assert.equal(r.status, 200, r.error ?? "");
		const sid = await runningOn(w, id, "rho");
		const init = await sessionInitLine(w, "rho", sid);
		assert.equal(git(init.cwd, "rev-parse", "HEAD"), upMain(w));
		const out = await sessionOut(w, "rho", sid);
		assert.ok(out.includes("Takeover:"));
		assert.ok(out.includes("base"), "names the base as the start");
		assert.ok(out.includes("Unpushed changes"));
		assert.equal(
			reassignEvent(w, id),
			"Reassigned: NOVA → Rho (taking over from base)",
		);
	});

	test("the takeover brief lists the hub's progress, decisions (the overruled one with its note), blocker, unconverted followups and the signed note, labelled hub-provided, and says another runner takes over, not the same session [FOX-65 AC8]", async () => {
		const w = await freshWorld();
		await upRunner(w, "rho");
		const d = await deviceOf(w);
		const { id } = await ranOnReady(w, d.key, "nova", "接手簡報", {
			prompt: "PROMPT-補充指示",
			need: "BLK-卡點說明",
			before: (tid, sid) => {
				w.tickets.sessionOp(tid, sid, "progress", { text: "PROG-做到一半" });
				w.tickets.sessionOp(tid, sid, "decision", {
					what: "DEC-讀成甲",
					why: "規格沒說",
				});
				w.tickets.reviewDecision(tid, "D1", "overruled", "NOTE-改成乙");
				w.tickets.sessionOp(tid, sid, "followup", {
					title: "FU-之後再做",
					note: "範圍外",
					severity: "later",
					effect: "e",
				});
			},
		});
		const r = await reassignTo(w, d.key, id, "rho");
		assert.equal(r.status, 200, r.error ?? "");
		const body = r.ticket?.authorization?.body;
		assert.equal(body?.prompt, "PROMPT-補充指示", "the note is kept");
		assert.deepEqual(body?.notes, { D1: "NOTE-改成乙" }, "notes kept");
		const sid = await runningOn(w, id, "rho");
		const out = await waitFor(async () => {
			const o = await sessionOut(w, "rho", sid);
			return o.includes("PROG-做到一半") && o;
		}, "the brief");
		for (const s of [
			"PROG-做到一半",
			"DEC-讀成甲",
			"NOTE-改成乙",
			"BLK-卡點說明",
			"FU-之後再做",
			"PROMPT-補充指示",
			"supplied by the hub",
			"Takeover:",
			"not the same session",
		])
			assert.ok(out.includes(s), `the brief has ${s}`);
	});

	test("reassigned to the Rho while NOVA was offline: NOVA back closes the old session (worktree and branch, uncommitted work too); reassigned back to NOVA later it opens a new session, not a resume [FOX-65 AC9]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		const d = await deviceOf(w);
		const id = await readyTicket(w, "改派後清舊 session");
		const sidN = await runningOn(w, id, "nova");
		await sessionIdle(w, "nova", sidN);
		const wtN = worktreeOf(w, "nova", sidN);
		await writeFile(join(wtN, "wip.txt"), "uncommitted\n");
		blockOn(w, id, sidN);
		await stopRunner(w, "nova");
		await answerReady(w, d.key, id);
		await upRunner(w, "rho");
		const there = await reassignTo(w, d.key, id, "rho");
		assert.equal(there.status, 200, there.error ?? "");
		const sidP = await runningOn(w, id, "rho");
		assert.ok(existsSync(wtN), "NOVA's worktree is there while it is away");
		await upRunner(w, "nova");
		await waitFor(
			() => !existsSync(wtN) && !hasBranch(w.clones.nova, `fox/${id8(sidN)}`),
			"NOVA closed and removed its old session",
		);
		// And back to NOVA, the Rho offline this time.
		await sessionIdle(w, "rho", sidP);
		blockOn(w, id, sidP);
		await stopRunner(w, "rho");
		await answerReady(w, d.key, id);
		const back = await reassignTo(w, d.key, id, "nova");
		assert.equal(back.status, 200, back.error ?? "");
		const sidN2 = await runningOn(w, id, "nova");
		assert.notEqual(sidN2, sidN, "a new session");
		const init = await sessionInitLine(w, "nova", sidN2);
		assert.ok(!init.argv.includes("--resume"), "not a resume");
		assert.ok(init.cwd.startsWith(worktreeOf(w, "nova", sidN2)));
	});

	test("NOVA's sessions cost $A, then the Rho's cost $B after the reassign: the ticket shows $A+$B [FOX-65 AC10]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		const d = await deviceOf(w);
		const id = await readyTicket(w, "跨 runner 費用");
		const sidN = await runningOn(w, id, "nova");
		await sessionIdle(w, "nova", sidN);
		const a = await d.command(
			"session.send",
			{ sessionId: sidN, text: "COST 0.5" },
			undefined,
			"nova",
		);
		assert.equal(a.ok, true, a.error ?? "");
		// The brief's turn (0.001) and this one.
		await waitFor(() => near(must(w, id).costUsd, 0.501), "NOVA's cost");
		blockOn(w, id, sidN);
		await stopRunner(w, "nova");
		await answerReady(w, d.key, id);
		await upRunner(w, "rho");
		const r = await reassignTo(w, d.key, id, "rho");
		assert.equal(r.status, 200, r.error ?? "");
		const sidP = await runningOn(w, id, "rho");
		await sessionIdle(w, "rho", sidP);
		await waitFor(() => d.runner("rho")?.online, "device sees the Rho");
		const b = await d.command(
			"session.send",
			{ sessionId: sidP, text: "COST 0.25" },
			undefined,
			"rho",
		);
		assert.equal(b.ok, true, b.error ?? "");
		await waitFor(
			() => near(must(w, id).costUsd, 0.501 + 0.251),
			"the ticket shows A + B",
		);
	});

	test("after the reassign the Rho hands in; 驗收 goes to the Rho, reads its branch from fox-sync and merges it (NOVA's handed-in work included) [FOX-65 AC11]", async () => {
		const w = await freshWorld();
		const d = await deviceOf(w);
		const h = await handedIn(w, "nova", "改派後驗收", "n.txt", "nova\n");
		await answerReady(w, d.key, h.id);
		await upRunner(w, "rho");
		const r = await reassignTo(w, d.key, h.id, "rho");
		assert.equal(r.status, 200, r.error ?? "");
		const sid = await runningOn(w, h.id, "rho");
		await sessionIdle(w, "rho", sid);
		const wt = worktreeOf(w, "rho", sid);
		await writeFile(join(wt, "p.txt"), "rho\n");
		git(wt, "add", ".");
		git(wt, "commit", "-qm", "rho's part");
		await handInFrom(w, "rho", sid);
		const t = must(w, h.id);
		assert.equal(t.status, "review");
		assert.equal(t.delivery?.branch, `fox/${id8(sid)}`);
		await waitFor(() => d.runner("rho")?.online, "device sees the Rho");
		await d.accept(t);
		await done(w, h.id);
		assert.ok(
			w.ops.some((o) => o.op === "accept" && o.from === "rho"),
			"the Rho ran the 驗收",
		);
		assert.equal(git(w.up, "show", "main:p.txt"), "rho");
		assert.equal(git(w.up, "show", "main:n.txt"), "nova");
	});

	test("after the reassign the Rho's hand-in conflicts at 驗收: the conflict return goes back only to the Rho's session, never to NOVA's [FOX-65 AC11]", async () => {
		const w = await freshWorld();
		const d = await deviceOf(w);
		const h = await handedIn(w, "nova", "改派後衝突", "f.txt", "nova side\n");
		await answerReady(w, d.key, h.id);
		await upRunner(w, "rho");
		const r = await reassignTo(w, d.key, h.id, "rho");
		assert.equal(r.status, 200, r.error ?? "");
		const sid = await runningOn(w, h.id, "rho");
		await sessionIdle(w, "rho", sid);
		const wt = worktreeOf(w, "rho", sid);
		await writeFile(join(wt, "f.txt"), "rho side\n");
		git(wt, "add", ".");
		git(wt, "commit", "-qm", "rho's side");
		await handInFrom(w, "rho", sid);
		await moveMain(w, "f.txt", "main side\n");
		await upRunner(w, "nova");
		await waitFor(
			() => d.runner("rho")?.online && d.isOnline("nova"),
			"device sees both",
		);
		await d.accept(must(w, h.id));
		await waitFor(
			() => must(w, h.id).status === "running",
			"back to running on the conflict return",
		);
		const t = must(w, h.id);
		assert.equal(t.ranOn, "rho");
		assert.equal(t.sessions.at(-1), sid, "the Rho's own session");
		await waitFor(
			async () => /conflict fix only/.test(await sessionOut(w, "rho", sid)),
			"small-fix brief on the Rho",
		);
		assert.equal((await sessionDirs(w, "nova")).length, 0, "nothing on NOVA");
	});
});
