import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionInfo } from "../../shared/src/index.ts";
import { toggleChoice } from "../web/src/multi-choice.ts";
import type { Store } from "../web/src/repos.ts";
import {
	layoutSessions,
	loadSessionFilter,
	SESSION_FILTER_KEY,
	type SessionFilter,
	STATE_CHOICES,
	saveSessionFilter,
	sessionKind,
} from "../web/src/session-filter.ts";

const mem = (): Store => {
	const data = new Map<string, string>();
	return {
		get: (k) => data.get(k) ?? null,
		set: (k, v) => void data.set(k, v),
	};
};
const s = (id: string, o: Partial<SessionInfo> = {}): SessionInfo => ({
	sessionId: id,
	cwd: "/r",
	repo: "/r",
	createdAt: "2026-11-28T00:00:00.000Z",
	lastActivity: "2026-11-28T00:00:00.000Z",
	title: id,
	running: false,
	waiting: false,
	busy: false,
	...o,
});
const at = (min: number) =>
	new Date(Date.UTC(2026, 10, 28, 0, min)).toISOString();
const NONE: SessionFilter = { repo: "", kind: "", state: [] };
const shape = (list: SessionInfo[], f = NONE) =>
	layoutSessions(list, { ...f }).map((sec) => [
		sec.key,
		sec.count,
		sec.groups.map((g) => [
			g.head.sessionId,
			...g.workers.map((w) => w.sessionId),
		]),
	]);

test("sections: a group with any member not ended is 進行中; newest activity first; empty ones left out (FOX-16)", () => {
	const list = [
		s("old", { lastActivity: at(1) }),
		s("new", { lastActivity: at(9) }),
		s("m", { manager: true, lastActivity: at(2) }),
		s("w1", { parent: "m", running: true, lastActivity: at(3) }),
		s("w2", { parent: "m", lastActivity: at(5) }),
	];
	assert.deepEqual(shape(list), [
		["active", 3, [["m", "w2", "w1"]]],
		["ended", 2, [["new"], ["old"]]],
	]);
	assert.deepEqual(shape(list.slice(0, 2)), [["ended", 2, [["new"], ["old"]]]]);
});

test("filters: repo, 類型, 狀態; archived ones only under 已封存; a worker without its manager stands alone (FOX-16)", () => {
	const list = [
		s("a", { repo: "/x", running: true }),
		s("b", { planner: true }),
		s("m", { manager: true }),
		s("w", { parent: "m", busy: true, running: true }),
		s("gone", { archived: true }),
	];
	assert.deepEqual(shape(list, { ...NONE, repo: "/x" }), [
		["active", 1, [["a"]]],
	]);
	assert.deepEqual(shape(list, { ...NONE, kind: "worker" }), [
		["active", 1, [["w"]]],
	]);
	assert.deepEqual(shape(list, { ...NONE, kind: "planner" }), [
		["ended", 1, [["b"]]],
	]);
	assert.deepEqual(shape(list, { ...NONE, state: ["busy"] }), [
		["active", 1, [["w"]]],
	]);
	assert.deepEqual(
		shape(list, { ...NONE, state: ["busy", "waiting", "idle", "setup"] }),
		[["active", 2, [["a"], ["w"]]]],
	);
	assert.deepEqual(shape(list, { ...NONE, state: ["archived"] }), [
		["archived", 1, [["gone"]]],
	]);
	assert.equal(sessionKind(list[0]), "plain");
	assert.equal(sessionKind(list[3]), "worker");
});

test("the filter is kept in the store; junk reads as all (FOX-16)", () => {
	const store = mem();
	assert.deepEqual(loadSessionFilter(store), NONE);
	saveSessionFilter(store, {
		repo: "/x",
		kind: "manager",
		state: ["ended", "busy"],
	});
	assert.deepEqual(loadSessionFilter(store), {
		repo: "/x",
		kind: "manager",
		state: ["busy", "ended"],
	});
	store.set(SESSION_FILTER_KEY, '{"kind":"boss","state":"nope","repo":3}');
	assert.deepEqual(loadSessionFilter(store), NONE);
	store.set(SESSION_FILTER_KEY, "{");
	assert.deepEqual(loadSessionFilter(store), NONE);
});

test("a manager whose live worker the filter hides stays in 進行中 (FOX-16)", () => {
	const list = [
		s("m", { manager: true }),
		s("w", { parent: "m", running: true }),
	];
	assert.deepEqual(shape(list, { ...NONE, kind: "manager" }), [
		["active", 1, [["m"]]],
	]);
});

test("an archived worker stopped by an error does not hold its manager in Active (FOX-357)", () => {
	const stopped = { reason: "boom", at: at(1) };
	const list = [
		s("m", { manager: true }),
		s("w", { parent: "m", archived: true, stopped }),
	];
	assert.deepEqual(shape(list, NONE), [["ended", 1, [["m"]]]]);
});

test("under a 狀態 filter only what is shown places a group (FOX-16)", () => {
	const list = [
		s("m", { manager: true }),
		s("w", { parent: "m", busy: true, running: true }),
	];
	assert.deepEqual(shape(list, { ...NONE, state: ["ended"] }), [
		["ended", 1, [["m"]]],
	]);
});

test('an old single-value 狀態 loads as choices: live → the live tags, "" → none, one tag → it (FOX-52)', () => {
	const store = mem();
	const load = (state: unknown) => {
		store.set(
			SESSION_FILTER_KEY,
			JSON.stringify({ repo: "", kind: "", state }),
		);
		return loadSessionFilter(store).state;
	};
	assert.deepEqual(load("live"), [
		"busy",
		"waiting",
		"stopped",
		"idle",
		"setup",
	]);
	assert.deepEqual(load(""), []);
	assert.deepEqual(load("archived"), ["archived"]);
	assert.deepEqual(load("waiting"), ["waiting"]);
	assert.deepEqual(load("nope"), []);
	assert.deepEqual(load(["ended", "x", "busy"]), ["busy", "ended"]);
	assert.deepEqual(load(["busy", "archived"]), ["archived"]);
});

test("with several tags chosen a group sits by its shown members: a shown busy worker keeps an ended manager 進行中 (FOX-52)", () => {
	const list = [
		s("m", { manager: true }),
		s("w", { parent: "m", busy: true, running: true }),
		s("e"),
	];
	assert.deepEqual(shape(list, { ...NONE, state: ["busy", "ended"] }), [
		["active", 2, [["m", "w"]]],
		["ended", 1, [["e"]]],
	]);
});

test("marked groups come first, untouched by any filter, and nowhere else (FOX-283)", () => {
	const list = [
		s("live", { running: true, lastActivity: at(9) }),
		s("e", { repo: "/x" }),
		s("me", { marked: true, lastActivity: at(1) }),
		s("ma", { marked: true, archived: true, lastActivity: at(5) }),
	];
	const marked = ["marked", 2, [["ma"], ["me"]]];
	assert.deepEqual(shape(list), [
		marked,
		["active", 1, [["live"]]],
		["ended", 1, [["e"]]],
	]);
	assert.deepEqual(shape(list, { repo: "/x", kind: "planner", state: [] }), [
		marked,
	]);
	assert.deepEqual(shape(list, { ...NONE, state: ["archived"] }), [marked]);
});

test("a marked manager's workers go with it, but not one archived on its own, which only the Archived filter shows (FOX-283)", () => {
	const workers = [
		s("w1", { parent: "m", running: true, lastActivity: at(3) }),
		s("w2", { parent: "m", lastActivity: at(2) }),
		s("alone", { parent: "m", archived: true, archivedAlone: true }),
	];
	const m = s("m", { manager: true, marked: true });
	assert.deepEqual(shape([m, ...workers]), [
		["marked", 3, [["m", "w1", "w2"]]],
	]);
	assert.deepEqual(shape([m, ...workers], { ...NONE, state: ["archived"] }), [
		["marked", 3, [["m", "w1", "w2"]]],
		["archived", 1, [["alone"]]],
	]);
	// Archived whole: the workers archived with it stay with it.
	assert.deepEqual(
		shape([
			{ ...m, archived: true },
			s("with", { parent: "m", archived: true }),
			workers[2],
		]),
		[["marked", 2, [["m", "with"]]]],
	);
	// And when only the manager came back.
	assert.deepEqual(shape([m, s("with", { parent: "m", archived: true })]), [
		["marked", 2, [["m", "with"]]],
	]);
});

test("picking 已封存 drops every other 狀態; picking another drops 已封存; the rest stay in option order (FOX-52)", () => {
	const pick = (chosen: SessionFilter["state"], v: (typeof chosen)[number]) =>
		toggleChoice(STATE_CHOICES, chosen, v);
	assert.deepEqual(pick(["busy", "ended"], "archived"), ["archived"]);
	assert.deepEqual(pick(["archived"], "busy"), ["busy"]);
	assert.deepEqual(pick(["ended"], "busy"), ["busy", "ended"]);
	assert.deepEqual(pick(["busy", "ended"], "busy"), ["ended"]);
	assert.deepEqual(pick(["archived"], "archived"), []);
});
