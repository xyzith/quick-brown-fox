import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type DeviceList,
	type DeviceListState,
	deviceListState,
	generateSigningKey,
	type JoinRequest,
	joinCode,
	type ListedDevice,
	type SigningKey,
	signDeviceList,
} from "@fox/shared";
import type { Api } from "../web/src/api.ts";
import {
	JoinEnded,
	type SavedDevices,
	SharedDevices,
	signedLines,
} from "../web/src/shared-devices.ts";

const T0 = "2026-01-01T00:00:00.000Z";
const NONE: DeviceListState = { version: 0, digest: null, devices: [] };
const device = (k: SigningKey, name: string): ListedDevice => ({
	pub: k.pub,
	name,
	pairedAt: T0,
});

class FakeHub {
	lists: DeviceList[] = [];
	joins: JoinRequest[] = [];
	readonly api = (async (method: string, path = "", body?: unknown) => {
		if (method === "GET")
			return structuredClone({ lists: this.lists, joins: this.joins });
		if (path === "/joins") {
			this.joins.push(body as JoinRequest);
			return {};
		}
		const { list } = body as { list: DeviceList };
		const last = this.lists.at(-1)?.body.version ?? 0;
		if (list.body.version <= last) throw new Error("changed meanwhile");
		this.lists.push(list);
		this.joins = this.joins.filter(
			(j) => !list.body.devices.some((d) => d.pub === j.pub),
		);
		return {};
	}) as Api;
}

type RunnerState = DeviceListState | "offline" | "unknown";

interface PageOptions {
	/** Runners whose key is only the hub's word. */
	seen?: string[];
	/** Runners whose key was saved before pins noted where it came from. */
	old?: string[];
	/** Another page's, for a reload. */
	store?: { saved?: SavedDevices };
}

function page(
	hub: FakeHub,
	key: SigningKey,
	runners: Record<string, RunnerState> = {},
	saved?: DeviceList,
	{
		seen = [],
		old = [],
		store = { saved: saved && { lists: [saved] } },
	}: PageOptions = {},
) {
	const given: string[] = [];
	const conn = {
		key,
		get runners() {
			return Object.keys(runners).map((id) => ({ id, name: id }));
		},
		nameOf: (id: string) => id,
		isOnline: (id: string) => runners[id] !== "offline",
		usable: (id: string) => runners[id] !== "offline",
		paired: (id: string) =>
			runners[id] !== "offline" && !seen.includes(id) && !old.includes(id),
		maybePaired: (id: string) =>
			runners[id] !== "offline" && !seen.includes(id),
		read: async (_t: string, b: { list?: DeviceList }, id: string) => {
			if (runners[id] === "unknown") throw new Error("unknown-key");
			if (b.list) given.push(`${id} ${b.list.body.version}`);
			return runners[id];
		},
	};
	const shared = new SharedDevices(
		conn as unknown as ConstructorParameters<typeof SharedDevices>[0],
		hub.api,
		{
			load: async () => structuredClone(store.saved),
			save: async (s) => {
				store.saved = structuredClone(s);
			},
		},
	);
	return { shared, store, given };
}

async function world() {
	const hub = new FakeHub();
	const [a, b, c] = await Promise.all([
		generateSigningKey(),
		generateSigningKey(),
		generateSigningKey(),
	]);
	const first = await signDeviceList(a, {
		version: 1,
		prev: null,
		devices: [device(a, "A")],
	});
	hub.lists.push(first);
	return { hub, a, b, c, first };
}

const names = (s: SharedDevices) => s.devices.map((d) => d.name);

test("a browser that asks shows the approver's code, and joins once approved", async () => {
	const { hub, a, b, first } = await world();
	const A = page(hub, a, {}, first).shared;
	const B = page(hub, b);
	await B.shared.ask("B");
	await A.refresh();
	assert.equal(A.waiting.length, 1);
	assert.equal(A.waiting[0].code, B.shared.asking?.code);
	assert.equal(A.waiting[0].code.length, 16);
	await A.approve(A.waiting[0]);
	assert.deepEqual(names(A), ["A", "B"]);
	assert.equal(A.waiting.length, 0);
	assert.equal(await B.shared.refresh(), false);
	assert.equal(B.shared.list, undefined);
	assert.equal(await B.shared.confirm(), true);
	assert.equal(B.shared.status, "listed");
	assert.equal(B.store.saved?.lists.at(-1)?.body.version, 2);
});

test("a list the hub made up is not used before the owner compared the code", async () => {
	const { b, c } = await world();
	const hub = new FakeHub();
	const fake = await signDeviceList(c, {
		version: 1,
		prev: null,
		devices: [device(c, "A")],
	});
	hub.lists = [fake];
	const B = page(hub, b, { one: { ...NONE, devices: [device(b, "B")] } });
	await B.shared.ask("B");
	const code = B.shared.asking?.code;
	hub.lists.push(
		await signDeviceList(c, {
			version: 2,
			prev: (await deviceListState(fake)).digest,
			devices: [device(c, "A"), device(b, "B")],
		}),
	);
	hub.joins = [];
	assert.equal(await B.shared.refresh(), false);
	assert.equal(B.shared.list, undefined);
	assert.equal(B.shared.asking?.code, code);
	assert.deepEqual(B.shared.devices, []);
	assert.deepEqual(B.given, []);
});

test("a listed browser gives its list to the runners it paired with, once each", async () => {
	const { hub, a, first } = await world();
	const state = await deviceListState(first);
	const A = page(hub, a, { one: state, two: "offline", three: state }, first, {
		seen: ["three"],
		store: { saved: { lists: [first] } },
	});
	await A.shared.refresh();
	await A.shared.refresh();
	assert.deepEqual(A.given, ["one 1"]);
});

test("a swapped key gives the approver another code", async () => {
	const { hub, a, b, c, first } = await world();
	const A = page(hub, a, {}, first).shared;
	const B = page(hub, b).shared;
	await B.ask("B");
	hub.joins = [{ pub: c.pub, name: "B" }];
	await A.refresh();
	assert.notEqual(A.waiting[0].code, B.asking?.code);
});

test("a made-up list gives the new browser another code, and it never moves to one by itself", async () => {
	const { hub, a, b, c, first } = await world();
	const A = page(hub, a, {}, first).shared;
	await A.refresh();
	const real = hub.lists;
	const fake = await signDeviceList(c, {
		version: 1,
		prev: null,
		devices: [device(c, "A")],
	});
	hub.lists = [fake];
	const B = page(hub, b);
	await B.shared.ask("B");
	const digest = (await deviceListState(first)).digest as string;
	assert.notEqual(
		B.shared.asking?.code,
		await joinCode({ pub: b.pub, name: "B" }, digest),
	);

	hub.lists = real;
	const B2 = page(hub, b);
	await B2.shared.ask("B");
	hub.lists = [
		await signDeviceList(c, {
			version: 5,
			prev: null,
			devices: [device(c, "A"), device(b, "B")],
		}),
	];
	await assert.rejects(B2.shared.refresh(), JoinEnded);
	assert.equal(B2.shared.asking, undefined);
	assert.deepEqual(B2.store.saved?.lists, []);
});

test("the first list has the devices of every runner", async () => {
	const { a, b, c } = await world();
	const hub = new FakeHub();
	const A = page(hub, a, {
		one: { ...NONE, devices: [device(a, "A"), device(b, "B")] },
		two: { ...NONE, devices: [device(a, "A"), device(c, "C")] },
	}).shared;
	await A.refresh();
	assert.equal(A.status, "none");
	const survey = await A.survey();
	assert.deepEqual(survey.missing, []);
	await A.create(survey);
	assert.deepEqual(names(A).sort(), ["A", "B", "C"]);
	assert.equal(hub.lists[0].body.version, 1);
	assert.equal(A.status, "listed");
});

test("no first list while a runner is offline or does not know this browser", async () => {
	const { a } = await world();
	const hub = new FakeHub();
	const A = page(hub, a, {
		one: { ...NONE, devices: [device(a, "A")] },
		two: "offline",
		three: "unknown",
	}).shared;
	const survey = await A.survey();
	assert.deepEqual(
		survey.missing.map((m) => m.name),
		["two", "three"],
	);
	await assert.rejects(A.create(survey));
	assert.equal(hub.lists.length, 0);
});

test("a survey leaves out what only a runner behind the newest version still has", async () => {
	const { hub, a, b, c, first } = await world();
	const one = await deviceListState(first);
	const old = { ...one, devices: [device(a, "A"), device(b, "Removed")] };
	const second = await signDeviceList(a, {
		version: 2,
		prev: one.digest,
		devices: [device(a, "A")],
	});
	hub.lists.push(second);
	const two = await deviceListState(second);
	const C = page(hub, c, {
		one: old,
		two: { ...two, devices: [...two.devices, device(c, "C")] },
	}).shared;
	const { next } = await C.survey();
	assert.deepEqual(
		next.devices.map((d) => d.name),
		["A", "C"],
	);
	assert.equal(next.prev, two.digest);
	assert.equal(next.version, 3);
});

test("with a list, what only runners without one have is left out and named, but this browser is added", async () => {
	const { hub, a, b, c, first } = await world();
	const only = { ...NONE, devices: [device(b, "Removed"), device(c, "C")] };
	const C = page(hub, c, {
		one: await deviceListState(first),
		two: only,
		three: only,
	}).shared;
	const { next, left } = await C.survey();
	assert.deepEqual(
		next.devices.map((d) => d.name),
		["A", "C"],
	);
	assert.deepEqual(left, [
		{ ...device(b, "Removed"), runners: ["two", "three"] },
	]);
	const A = page(hub, a, { two: only }, first).shared;
	await A.refresh();
	assert.deepEqual(
		(await A.survey()).left.map((d) => d.name),
		["Removed", "C"],
	);
});

test("a browser that adds itself from the runners ends its own request, a failed try does not", async () => {
	const { hub, c, first } = await world();
	const state = await deviceListState(first);
	const C = page(hub, c, {
		one: { ...state, devices: [...state.devices, device(c, "C")] },
	});
	await C.shared.ask("C");
	const survey = await C.shared.survey();
	const stale = { ...survey, next: { ...survey.next, version: 1 } };
	await assert.rejects(C.shared.create(stale), /changed meanwhile/);
	assert.ok(C.shared.asking?.code);
	await C.shared.create(survey);
	assert.equal(C.shared.asking, undefined);
	assert.equal(C.store.saved?.ask, undefined);
	assert.equal(C.shared.status, "listed");
});

test("a browser without a list takes the version its runners are on, not just the hub's newest", async () => {
	const { hub, a, c, first } = await world();
	hub.lists.push(
		await signDeviceList(c, {
			version: 9,
			prev: null,
			devices: [device(c, "Hub")],
		}),
	);
	const A = page(hub, a, { one: await deviceListState(first) }).shared;
	await A.refresh();
	assert.deepEqual(names(A), ["A"]);
	assert.equal(A.status, "outside");
	await assert.rejects(A.remove(c.pub), /not on the newest/);
});

test("removing a device, and giving a restored hub its newest version back", async () => {
	const { hub, a, b, first } = await world();
	const both = await signDeviceList(a, {
		version: 2,
		prev: (await deviceListState(first)).digest,
		devices: [device(a, "A"), device(b, "B")],
	});
	hub.lists.push(both);
	const A = page(hub, a, {}, first).shared;
	const B = page(hub, b, {}, both).shared;
	await A.refresh();
	await A.remove(b.pub);
	assert.deepEqual(names(A), ["A"]);
	await B.refresh();
	assert.equal(B.status, "outside");
	hub.lists = [first, both];
	await A.refresh();
	assert.equal(A.list?.body.version, 3);
	assert.equal(hub.lists.at(-1)?.body.version, 3);
	hub.lists = [first];
	await A.refresh();
	assert.deepEqual(
		hub.lists.map((l) => l.body.version),
		[1, 2, 3],
	);
});

test("a runner the hub made up vouches for no list and adds no device", async () => {
	const { hub, a, c, first } = await world();
	const fake = await signDeviceList(c, {
		version: 9,
		prev: null,
		devices: [device(a, "A"), device(c, "Hub")],
	});
	hub.lists.push(fake);
	const real = await deviceListState(first);
	const runners = { real, fake: await deviceListState(fake) };
	const A = page(hub, a, runners, undefined, { seen: ["fake"] }).shared;
	await A.refresh();
	assert.deepEqual(names(A), ["A"]);
	const survey = await A.survey();
	assert.deepEqual(
		survey.missing.map((m) => m.name),
		["fake"],
	);
});

test("a runner only the hub vouches for blocks signing, whatever list it says it follows", async () => {
	const { hub, a, c, first } = await world();
	const real = await deviceListState(first);
	const devices = [device(a, "A"), device(c, "Hub")];
	const none = { version: 1, digest: null, devices };
	const cases = [
		{ list: first, real, lie: { ...real, devices } },
		{ list: first, real, lie: { ...real, version: 9, devices } },
		{ list: undefined, real: { ...none, version: 0 }, lie: none },
	];
	for (const { list, real, lie } of cases) {
		const runners = { real, fake: lie };
		const A = page(hub, a, runners, list, { seen: ["fake"] }).shared;
		await A.refresh();
		const survey = await A.survey();
		assert.deepEqual(
			survey.missing.map((m) => [m.name, m.why]),
			[["fake", "pair it with this browser first"]],
		);
		await assert.rejects(A.create(survey));
	}
});

test("a runner key from before pins noted their source counts only where the owner confirms", async () => {
	const { hub, a, b, first } = await world();
	const runners = { one: await deviceListState(first) };
	const A = page(hub, a, runners, undefined, { old: ["one"] });
	await A.shared.refresh();
	assert.equal(A.shared.list, undefined);
	assert.equal(A.shared.status, "outside");
	const survey = await A.shared.survey();
	assert.deepEqual(survey.missing, []);
	await A.shared.create(survey);
	assert.equal(A.shared.status, "listed");
	assert.deepEqual(names(A.shared), ["A"]);
	const both = await signDeviceList(a, {
		version: 3,
		prev: (await deviceListState(hub.lists.at(-1) as DeviceList)).digest,
		devices: [device(a, "A"), device(b, "B")],
	});
	hub.lists.push(both);
	await A.shared.refresh();
	assert.deepEqual(names(A.shared), ["A", "B"]);
	assert.deepEqual(A.given, ["one 3"]);
});

test("a page whose newest version is not the hub's says so and goes on from the runners'", async () => {
	const { hub, a, b, first } = await world();
	const prev = (await deviceListState(first)).digest;
	const mine = await signDeviceList(a, {
		version: 2,
		prev,
		devices: [device(a, "A"), device(b, "B")],
	});
	const theirs = await signDeviceList(b, {
		version: 2,
		prev,
		devices: [device(b, "B"), device(a, "A")],
	});
	hub.lists.push(theirs);
	const state = await deviceListState(theirs);
	const A = page(hub, a, { one: state }, mine).shared;
	await A.refresh();
	assert.equal(A.status, "outside");
	const { next } = await A.survey();
	assert.equal(next.prev, state.digest);
	assert.equal(next.version, 3);
});

test("a request to join outlives a reload, with the code it showed", async () => {
	const { hub, a, b, first } = await world();
	const A = page(hub, a, {}, first).shared;
	const before = page(hub, b);
	await before.shared.ask("B");
	assert.equal(await before.shared.confirm(), false);
	await A.refresh();
	await A.approve(A.waiting[0]);
	const after = page(hub, b, {}, undefined, { store: before.store }).shared;
	assert.equal(await after.refresh(), true);
	assert.equal(after.status, "listed");
	assert.equal(before.store.saved?.ask, undefined);

	const c = await generateSigningKey();
	const C = page(hub, c);
	await C.shared.ask("C");
	const again = page(hub, c, {}, undefined, { store: C.store }).shared;
	assert.equal(await again.refresh(), false);
	assert.equal(again.asking?.code, C.shared.asking?.code);
});

test("what a removed device signed is listed, Weekly check settings too", () => {
	const lines = signedLines({
		repos: ["other-repo"],
		weekly: true,
		tickets: [
			{ id: 7, title: "Do it", status: "ready" },
			{ id: 8, title: "Go on", status: "running" },
		],
	});
	assert.equal(lines.length, 4);
	assert.match(lines[0], /other-repo/);
	assert.match(lines[1], /Weekly check/);
	assert.match(lines[2], /FOX-7 Do it \(Approved\): .*Approve it again/);
	assert.match(
		lines[3],
		/FOX-8 Go on \(Running\): Its tests will be refused.*Unblock/,
	);
});
