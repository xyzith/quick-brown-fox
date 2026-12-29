import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { test } from "node:test";
import type { TicketStatus } from "../../shared/src/index.ts";
import { DONE_MS, ROUNDS, TicketWatch } from "../web/src/mascot-pose.ts";

const list = (...statuses: TicketStatus[]) =>
	statuses.map((status, i) => ({ id: i + 1, status }));

test("TicketWatch: a ticket that becomes running is a start; the first list and a same list are not", () => {
	const w = new TicketWatch();
	assert.equal(w.update(list("running", "ready"), 0), false);
	assert.equal(w.update(list("running", "ready"), 0), false);
	assert.equal(w.update(list("running", "running"), 0), true);
	assert.equal(w.update(list("running", "blocked"), 0), false);
	assert.equal(w.update(list("running", "running"), 0), true);
	assert.equal(w.update(list("running", "running", "running"), 0), true);
});

test("TicketWatch: the pose is asking, then just done for its time, then working, then idle", () => {
	const w = new TicketWatch();
	assert.equal(w.pose(false, 0), "idle");
	w.update(list("done", "running", "review"), 0);
	assert.equal(w.pose(false, 0), "working", "done before the page opened");
	w.update(list("done", "running", "done"), 1000);
	assert.equal(w.pose(false, 1000), "done");
	assert.equal(w.pose(true, 1000), "asking");
	assert.equal(w.pose(false, 1000 + DONE_MS), "working");
	w.update(list("done", "blocked", "done"), 2000);
	assert.equal(w.pose(false, 2000), "asking");
	w.update(list("done", "cancelled", "done"), 3000);
	assert.equal(w.pose(false, 1000 + DONE_MS), "idle");
});

test("the done pose breathes once, about 3 s, from the done picture and back to it for good", () => {
	const round = ROUNDS.done;
	assert.equal(round[0][0], "done");
	assert.deepEqual(round.at(-1), ["done", Infinity]);
	const ms = round.slice(0, -1).reduce((sum, [, ms]) => sum + ms, 0);
	assert.ok(ms > 2500 && ms < 3500, `${ms} ms`);
});

test("every picture a pose plays is in the assets", async () => {
	const files = await readdir(new URL("../web/assets/fox/", import.meta.url));
	for (const [name] of Object.values(ROUNDS).flat())
		assert.ok(files.includes(`${name}.webp`), name);
});
