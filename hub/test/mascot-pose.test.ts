import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import {
	type ManualStep,
	parseMotion,
	type TicketStatus,
} from "../../shared/src/index.ts";
import {
	ACTS,
	DONE_MS,
	lasts,
	nextAct,
	POSES,
	roundsOf,
	TicketWatch,
} from "../web/src/mascot-pose.ts";

const list = (...statuses: TicketStatus[]) =>
	statuses.map((status, i) => ({
		id: i + 1,
		status,
		manualSteps: [] as ManualStep[],
	}));

test("TicketWatch: a ticket that becomes running is a start; the first list and a same list are not", () => {
	const w = new TicketWatch();
	assert.equal(w.update(list("running", "ready"), 0), false);
	assert.equal(w.update(list("running", "ready"), 0), false);
	assert.equal(w.update(list("running", "running"), 0), true);
	assert.equal(w.update(list("running", "blocked"), 0), false);
	assert.equal(w.update(list("running", "running"), 0), true);
	assert.equal(w.update(list("running", "running", "running"), 0), true);
});

test("TicketWatch: the pose is blocked, then asking, then just done for its time, then working, then idle", () => {
	const w = new TicketWatch();
	assert.equal(w.pose(false, 0), "idle");
	w.update(list("done", "running", "review"), 0);
	assert.equal(w.pose(false, 0), "working", "done before the page opened");
	w.update(list("done", "running", "done"), 1000);
	assert.equal(w.pose(false, 1000), "done");
	assert.equal(w.pose(true, 1000), "asking");
	assert.equal(w.pose(false, 1000 + DONE_MS), "working");
	w.update(list("done", "blocked", "done"), 2000);
	assert.equal(w.pose(false, 2000), "blocked");
	assert.equal(w.pose(true, 2000), "blocked", "a chat waits too");
	w.update(list("done", "cancelled", "done"), 3000);
	assert.equal(w.pose(false, 1000 + DONE_MS), "idle");
});

test("TicketWatch: she waves for a ticket in review or with manual steps left, unless one runs", () => {
	const pose = (tickets: ReturnType<typeof list>) => {
		const w = new TicketWatch();
		w.update(tickets, 0);
		return w.pose(false, 0);
	};
	const withStep = (status: TicketStatus, step: Partial<ManualStep>) => {
		const [ticket] = list(status);
		const base = { id: "M1", title: "t", note: "n", by: "agent", at: "" };
		ticket.manualSteps = [{ ...base, when: "after", ...step } as ManualStep];
		return ticket;
	};
	assert.equal(pose(list("review", "done")), "asking");
	assert.equal(pose(list("review", "running")), "working");
	assert.equal(pose(list("review", "blocked")), "blocked");
	const left = withStep("done", {});
	assert.equal(pose([left]), "asking");
	assert.equal(pose([left, { ...list("running")[0], id: 2 }]), "working");
	assert.equal(pose([withStep("done", { doneAt: "x" })]), "idle");
	assert.equal(pose([withStep("ready", {})]), "idle", "not done yet");
});

const assets = new URL("../web/assets/fox/", import.meta.url);
const motion = async (name: string) =>
	parseMotion(await readFile(new URL(`motion/${name}.json`, assets), "utf8"));

test("the done pose breathes once, about 3 s, and is back at the done picture for good", async () => {
	const { keys, loop } = await motion("done");
	assert.equal(loop, undefined);
	assert.equal(keys[0].frame, "done");
	assert.equal(keys.at(-1)?.frame, "done");
	const ms = lasts(keys.slice(0, -1));
	assert.ok(ms > 2500 && ms < 3500, `${ms} ms`);
});

test("the blocked pose stares about 8 s, sighs, and is back at the stare", async () => {
	const { keys, loop } = await motion("blocked");
	assert.deepEqual(loop, [0, keys.length]);
	assert.equal(keys[0].frame, "blocked");
	assert.equal(keys[0].ms, 8000);
	assert.equal(keys.at(-1)?.frame, "blocked");
	assert.equal(lasts(keys), 11_780);
});

test("each working act plays whole rounds for about a minute", async () => {
	assert.equal(ACTS.length, 5);
	for (const act of ACTS) {
		const { keys, loop } =
			"motion" in act
				? await motion(act.motion)
				: { keys: act.cells, loop: undefined };
		const [from, to] = loop ?? [0, keys.length];
		const round = lasts(keys.slice(from, to));
		const ms = lasts(keys.slice(0, from)) + round * roundsOf(round);
		assert.ok(ms > 54_000 && ms < 66_000, `${JSON.stringify(act)}: ${ms} ms`);
		const sits = "motion" in act && act.sits !== undefined;
		assert.equal(lasts(keys.slice(to)), sits ? 300 : 0, "standing up");
	}
});

test("the next act is any but the last, each as likely", () => {
	for (const last of ACTS) {
		const next = [0, 0.25, 0.5, 0.75].map((r) => nextAct(last, () => r));
		assert.deepEqual(
			next,
			ACTS.filter((act) => act !== last),
		);
	}
});

test("everything a pose plays is in the assets", async () => {
	const files = await readdir(assets, { recursive: true });
	for (const act of [...Object.values(POSES), ...ACTS])
		if ("motion" in act)
			for (const piece of Object.keys((await motion(act.motion)).pictures))
				assert.ok(files.includes(`motion/${piece}`), piece);
		else
			for (const [name] of act.cells)
				assert.ok(files.includes(`${name}.webp`), name);
});
