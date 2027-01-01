import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionInfo } from "../../shared/src/index.ts";
import type { Store } from "../web/src/repos.ts";
import { ReadMarks, sessionState } from "../web/src/unread.ts";

const mem = (): Store & { data: Map<string, string> } => {
	const data = new Map<string, string>();
	return {
		data,
		get: (k) => data.get(k) ?? null,
		set: (k, v) => void data.set(k, v),
	};
};
const s = (id: string, o: Partial<SessionInfo> = {}): SessionInfo => ({
	sessionId: id,
	cwd: "/x",
	repo: "/x",
	createdAt: "2026-11-28T00:00:00.000Z",
	lastActivity: "2026-11-28T00:00:00.000Z",
	title: id,
	running: true,
	waiting: false,
	busy: false,
	...o,
});
const done = (id: string, at: string) => s(id, { doneAt: at });
const asking = (id: string, asks: string[]) =>
	s(id, { waiting: true, askId: asks.at(-1), asks });

test("sessionState: setup, then waiting, busy, idle (claude attached), ended (FOX-8)", () => {
	assert.equal(sessionState(s("a", { setup: true, busy: true })), "setup");
	assert.equal(sessionState(s("a", { waiting: true, busy: true })), "waiting");
	assert.equal(sessionState(s("a", { busy: true })), "busy");
	assert.equal(sessionState(s("a")), "idle");
	assert.equal(sessionState(s("a", { running: false })), "ended");
});

test("ReadMarks: a first open seeds everything seen; a newer doneAt is unread until marked; busy is not unread (FOX-8)", () => {
	const store = mem();
	const r = new ReadMarks(store);
	r.sync([done("a", "t1")]);
	assert.equal(r.unread(done("a", "t1")), undefined);
	assert.equal(r.unread(done("a", "t2")), "done");
	assert.equal(r.unread(s("a", { doneAt: "t2", busy: true })), undefined);
	assert.equal(r.unread(done("b", "t1")), "done", "new since the first open");
	assert.equal(r.mark(done("a", "t2")), true);
	assert.equal(new ReadMarks(store).unread(done("a", "t2")), undefined);
});

test("a session stopped by an error is neither idle nor ended, and unread even when claude is gone (FOX-357)", () => {
	const stopped = { reason: "boom", at: "t2" };
	const r = new ReadMarks(mem());
	r.sync([done("a", "t1")]);
	for (const running of [true, false]) {
		const a = s("a", { running, stopped, doneAt: "t2" });
		assert.equal(sessionState(a), "stopped");
		assert.equal(r.unread(a), "done");
	}
	assert.equal(sessionState(s("a", { stopped, busy: true })), "busy");
	r.mark(s("a", { running: false, stopped, doneAt: "t2" }));
	assert.equal(
		r.unread(s("a", { running: false, stopped, doneAt: "t2" })),
		undefined,
	);
});

test("ReadMarks: every pending question seen counts, so answering the newest does not re-flag the older (FOX-8)", () => {
	const r = new ReadMarks(mem());
	r.sync([]);
	assert.equal(r.unread(asking("a", ["r1", "r2"])), "ask");
	r.mark(asking("a", ["r1", "r2"]));
	assert.equal(r.unread(asking("a", ["r1"])), undefined);
	assert.equal(r.unread(asking("a", ["r1", "r3"])), "ask");
});

test("ReadMarks: two tabs on one device keep each other's marks; an empty list prunes nothing (FOX-8)", () => {
	const store = mem();
	const a = new ReadMarks(store);
	a.sync([done("x", "t0"), done("y", "t0")]);
	const b = new ReadMarks(store);
	a.mark(done("x", "t1"));
	b.mark(done("y", "t1"));
	const c = new ReadMarks(store);
	assert.equal(c.unread(done("x", "t1")), undefined);
	assert.equal(c.unread(done("y", "t1")), undefined);
	c.sync([]);
	assert.equal(new ReadMarks(store).unread(done("x", "t1")), undefined);
	c.sync([done("x", "t1")]);
	assert.equal(
		new ReadMarks(store).unread(done("y", "t1")),
		"done",
		"y gone, forgotten",
	);
});

test("ReadMarks: a record that is not an object is a first open (FOX-8)", () => {
	const store = mem();
	store.set("fox.read", "[]");
	const r = new ReadMarks(store);
	r.sync([done("a", "t1")]);
	assert.equal(r.unread(done("a", "t1")), undefined);
});

test("ReadMarks: a list missing a runner prunes nothing; a runner listed for the first time has its sessions seen; an old record keeps its marks (FOX-44)", () => {
	const store = mem();
	const r = new ReadMarks(store);
	const nova = (id: string, at: string) =>
		s(id, { doneAt: at, runner: "nova" });
	const rho = (id: string, at: string) => s(id, { doneAt: at, runner: "rho" });
	r.sync([nova("n1", "t1")], { answered: ["nova"], complete: false });
	// The Rho shows up later: what it has is not news.
	r.sync([nova("n1", "t1"), rho("p1", "t1")], {
		answered: ["nova", "rho"],
		complete: true,
	});
	assert.equal(r.unread(rho("p1", "t1")), undefined);
	assert.equal(r.unread(rho("p1", "t2")), "done", "a later turn is");
	// The Rho drops off: its marks stay.
	r.sync([nova("n1", "t1")], { answered: ["nova"], complete: false });
	assert.equal(r.unread(rho("p1", "t1")), undefined);
	// NOVA drops off: its marks stay too.
	r.sync([rho("p1", "t1")], { answered: ["rho"], complete: false });
	assert.equal(r.unread(nova("n1", "t1")), undefined);
	// Everyone answered and n1 is gone: forgotten.
	r.sync([rho("p1", "t1")], { answered: ["nova", "rho"], complete: true });
	assert.equal(r.unread(nova("n1", "t1")), "done");

	// A record from before #44 does not say whose sessions it knows: its marks
	// stay, every other session is first listed now.
	const old = mem();
	old.set("fox.read", JSON.stringify({ n1: { doneAt: "t1" } }));
	const o = new ReadMarks(old);
	o.sync([nova("n1", "t1"), nova("n2", "t1"), rho("p1", "t1")], {
		answered: ["nova", "rho"],
		complete: true,
	});
	assert.equal(o.unread(nova("n1", "t2")), "done", "a later turn is news");
	assert.equal(o.unread(nova("n2", "t1")), undefined, "first listed now");
	assert.equal(o.unread(rho("p1", "t1")), undefined, "the Rho's too");
});

test("ReadMarks: an ended session is not unread, keeps its mark, and counts again once resumed and idle (FOX-93)", () => {
	const store = mem();
	const r = new ReadMarks(store);
	r.sync([done("a", "t0")]);
	const ended = s("a", { doneAt: "t1", running: false });
	assert.equal(r.unread(ended), undefined);
	r.sync([ended]);
	assert.equal(new ReadMarks(store).unread(done("a", "t1")), "done");
	assert.equal(new ReadMarks(store).unread(done("a", "t2")), "done");
});

test("ReadMarks: seeing an ended session marks its last turn, so it does not count once resumed (FOX-93)", () => {
	const store = mem();
	const r = new ReadMarks(store);
	r.sync([done("a", "t0")]);
	assert.equal(r.mark(s("a", { doneAt: "t1", running: false })), true);
	assert.equal(new ReadMarks(store).unread(done("a", "t1")), undefined);
});
