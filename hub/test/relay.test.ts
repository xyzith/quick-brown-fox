import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import {
	ALL_CAPS,
	DEFAULT_QUOTA_THRESHOLDS,
	generateSigningKey,
	graceWait,
	NO_RUNNER,
	type RunnerId,
	runnerKeyCode,
	type SigningKey,
	signRunnerAuth,
} from "@fox/shared";
import { CLOSE, MAX_PENDING, Relay } from "../src/relay.ts";
import { RunnerStore, runnerIdOf } from "../src/runners.ts";
import { FakePeer, T } from "./fixtures/relay.ts";

const env = (type = "x") => ({
	v: 1,
	id: crypto.randomUUID(),
	ts: 1,
	from: "k",
	type,
	body: {},
	sig: "s",
});

let store: RunnerStore;
let relay: Relay;
let novaKey: SigningKey;
let rhoKey: SigningKey;
beforeEach(async () => {
	store = new RunnerStore(":memory:");
	relay = new Relay({ store });
	novaKey ??= await generateSigningKey();
	rhoKey ??= await generateSigningKey();
});

const hello = (k: SigningKey, name?: string) =>
	JSON.stringify({ t: "hello", runnerPub: k.pub, protocol: 1, name });

/** Connect, hello, sign the challenge. Returns the peer with frames cleared. */
async function connect(r: Relay, k: SigningKey, name?: string) {
	const p = new FakePeer();
	r.runnerConnected(p);
	await r.runnerMessage(p, hello(k, name));
	const ch = p.take();
	assert.equal(ch[0]?.t, "challenge");
	await r.runnerMessage(
		p,
		JSON.stringify({
			t: "auth",
			sig: await signRunnerAuth(k, ch[0].nonce as string),
		}),
	);
	return p;
}
/** A runner as the browser frame lists it (limits and order stripped by FakePeer). */
const view = (id: RunnerId, o: Record<string, unknown> = {}) => ({
	id,
	name: id,
	online: true,
	caps: { ...ALL_CAPS },
	agents: [],
	...o,
});
/** The browser frame with these runners (pick: the first online). */
const runnerFrame = (runners: Record<string, unknown>[], pick?: RunnerId) => ({
	t: "runner",
	runners,
	agentOrder: [],
	...(pick && { pick }),
});

/** Paired as runner `role` (its id and name) and connected. */
async function online(k: SigningKey, role: RunnerId = "nova", r = relay) {
	if (!store.get(k.pub)) store.add(k.pub, role, role);
	const p = await connect(r, k);
	assert.deepEqual(p.take(), [
		{ t: "thresholds", accounts: [] },
		{ t: "auth.state", state: "paired", id: role, name: role },
		{ t: "repos", repos: [] },
	]);
	return p;
}

describe("Relay", () => {
	test("runner frames carry each runner's limit and the order; setLimits stores, tells browsers and re-runs the scheduler; out-of-range limits are refused (#54)", () => {
		store.add(novaKey.pub, "NOVA", "nova");
		store.add(rhoKey.pub, "Rho", "rho");
		const b = new FakePeer();
		relay.browserConnected(b);
		const limits = (f: Record<string, unknown> | undefined) =>
			Object.fromEntries(
				((f?.runners ?? []) as { id: string; limit: number }[]).map((r) => [
					r.id,
					r.limit,
				]),
			);
		assert.deepEqual(limits(b.raw.at(-1)), { nova: 1, rho: 1 });
		assert.deepEqual(b.raw.at(-1)?.order, ["nova", "rho"]);
		let reruns = 0;
		relay.onSchedulingChange = () => reruns++;
		assert.deepEqual(relay.setLimits({ nova: 2, rho: 2 }), { nova: 2, rho: 2 });
		assert.deepEqual(store.limits(), { nova: 2, rho: 2 });
		assert.equal(reruns, 1);
		assert.deepEqual(b.raw.at(-2)?.t, "runners");
		assert.deepEqual(limits(b.raw.at(-1)), { nova: 2, rho: 2 });
		// One runner alone (FOX-106: limits by runner id).
		assert.deepEqual(relay.setLimits({ rho: 3 }), { nova: 2, rho: 3 });
		for (const bad of [
			{ nova: 0, rho: 1 },
			{ nova: 6, rho: 1 },
			{ nova: 1.5, rho: 1 },
			{ nova: "2", rho: 1 },
			{ "Not an id": 1 },
			undefined,
		])
			assert.throws(() => relay.setLimits(bad), /whole number 1–5/);
		assert.deepEqual(store.limits(), { nova: 2, rho: 3 });
		assert.equal(reruns, 2);
	});

	test("browser learns runner status on connect and on change", async () => {
		const b = new FakePeer();
		relay.browserConnected(b);
		assert.deepEqual(b.take(), [runnerFrame([])]);

		const r = await online(novaKey);
		// pick (#44): where the page sends a new session.
		assert.deepEqual(b.frames(), [
			runnerFrame([view("nova", { runnerPub: novaKey.pub })], "nova"),
		]);

		const late = new FakePeer();
		relay.browserConnected(late);
		assert.deepEqual(late.take(), [
			runnerFrame([view("nova", { runnerPub: novaKey.pub })], "nova"),
		]);

		relay.runnerClosed(r);
		assert.deepEqual(b.frames(), [
			runnerFrame([view("nova", { online: false })]),
		]);
	});

	test("browser cmd is forwarded with its conn id", async () => {
		const r = await online(novaKey);
		const b = new FakePeer();
		const conn = relay.browserConnected(b);
		const e = env();
		relay.browserMessage(conn, JSON.stringify({ t: "cmd", env: e }));
		assert.deepEqual(r.take(), [{ t: "cmd", conn, env: e }]);
	});

	test("cmd before the runner signed its challenge is dropped", async () => {
		store.add(novaKey.pub, "nova", "nova");
		const r = new FakePeer();
		relay.runnerConnected(r);
		await relay.runnerMessage(r, hello(novaKey));
		r.take();
		const b = new FakePeer();
		const conn = relay.browserConnected(b);
		relay.browserMessage(conn, JSON.stringify({ t: "cmd", env: env() }));
		assert.deepEqual(r.take(), []);
		assert.equal(relay.runnerState("nova").online, false);
	});

	test("runner send goes to one browser or all", async () => {
		const r = await online(novaKey);
		const a = new FakePeer();
		const b = new FakePeer();
		const ca = relay.browserConnected(a);
		relay.browserConnected(b);
		a.take();
		b.take();

		const one = env("ack");
		await relay.runnerMessage(
			r,
			JSON.stringify({ t: "send", to: ca, env: one }),
		);
		assert.deepEqual(a.take(), [{ t: "evt", env: one }]);
		assert.deepEqual(b.take(), []);

		const all = env("session.event");
		await relay.runnerMessage(r, JSON.stringify({ t: "send", env: all }));
		assert.deepEqual(a.take(), [{ t: "evt", env: all }]);
		assert.deepEqual(b.take(), [{ t: "evt", env: all }]);
	});

	test("send to a closed browser is dropped", async () => {
		const r = await online(novaKey);
		const a = new FakePeer();
		const ca = relay.browserConnected(a);
		relay.browserClosed(ca);
		a.take();
		await relay.runnerMessage(
			r,
			JSON.stringify({ t: "send", to: ca, env: env() }),
		);
		assert.deepEqual(a.take(), []);
	});

	test("a second connection of the same key replaces the first only once it signed", async () => {
		const r1 = await online(novaKey);
		const r2 = new FakePeer();
		relay.runnerConnected(r2);
		await relay.runnerMessage(r2, hello(novaKey));
		assert.equal(r1.closed?.code, undefined, "hello alone does not replace");
		const nonce = r2.take()[0].nonce as string;
		await relay.runnerMessage(
			r2,
			JSON.stringify({ t: "auth", sig: await signRunnerAuth(novaKey, nonce) }),
		);
		assert.equal(r1.closed?.code, CLOSE.replaced);

		const b = new FakePeer();
		const conn = relay.browserConnected(b);
		relay.browserMessage(conn, JSON.stringify({ t: "cmd", env: env() }));
		assert.equal(r1.take().length, 0);
		assert.equal(
			r2.frames().length,
			4,
			"thresholds + auth.state + repos + cmd",
		);

		// The replaced runner's late close and messages change nothing.
		b.take();
		relay.runnerClosed(r1);
		await relay.runnerMessage(r1, JSON.stringify({ t: "send", env: env() }));
		assert.deepEqual(b.take(), []);
		assert.equal(relay.runnerState("nova").online, true);
	});

	test("a runner that reconnects before its old connection closed shows offline in between: what went to the old one has no answer (FOX-276)", async () => {
		await online(novaKey);
		const b = new FakePeer();
		relay.browserConnected(b);
		b.take();
		await connect(relay, novaKey);
		const seen = b
			.take()
			.filter((f) => f.t === "runner")
			.map((f) => (f.runners as { online: boolean }[])[0].online);
		assert.deepEqual(seen, [false, true]);
	});

	test("malformed frames are ignored, not forwarded", async () => {
		const r = await online(novaKey);
		const b = new FakePeer();
		const conn = relay.browserConnected(b);
		b.take();
		for (const raw of [
			"{",
			"null",
			JSON.stringify({ t: "cmd" }),
			JSON.stringify({ t: "send", env: env() }),
		])
			relay.browserMessage(conn, raw);
		assert.deepEqual(r.take(), []);
		await relay.runnerMessage(
			r,
			JSON.stringify({ t: "cmd", conn, env: env() }),
		);
		assert.deepEqual(b.take(), []);
	});

	test("ping is answered by the hub itself, never forwarded", async () => {
		const r = new FakePeer();
		relay.runnerConnected(r);
		const ping = JSON.stringify({ t: "ping" });
		await relay.runnerMessage(r, ping);
		assert.deepEqual(r.take(), [{ t: "pong" }], "even before hello");
		const b = new FakePeer();
		const conn = relay.browserConnected(b);
		b.take();
		relay.browserMessage(conn, ping);
		assert.deepEqual(b.take(), [{ t: "pong" }]);
		assert.deepEqual(r.take(), []);
		await relay.runnerMessage(r, ping);
		assert.deepEqual(b.take(), [], "a runner pong never reaches browsers");
		r.take();

		// A closed runner gets no answer.
		relay.runnerClosed(r);
		await relay.runnerMessage(r, ping);
		assert.deepEqual(r.take(), []);
	});

	test("runner status (auto-start) reaches browsers and the scheduler; start frames go to the runner", async () => {
		const b = new FakePeer();
		relay.browserConnected(b);
		b.take();
		let changes = 0;
		relay.onRunnerChange = () => changes++;
		assert.equal(relay.toRunner("nova", { t: "start", ticket: 1 }), false);
		const r = await online(novaKey);
		await relay.runnerMessage(
			r,
			JSON.stringify({ t: "status", autoStart: false }),
		);
		assert.deepEqual(relay.runnerState("nova"), {
			online: true,
			name: "nova",
			autoStart: false,
		});
		assert.deepEqual(b.frames(), [
			runnerFrame([view("nova", { runnerPub: novaKey.pub })], "nova"),
			runnerFrame(
				[view("nova", { runnerPub: novaKey.pub, autoStart: false })],
				"nova",
			),
		]);
		assert.equal(changes, 2);
		assert.equal(relay.toRunner("nova", { t: "start", ticket: 3 }), true);
		assert.deepEqual(r.take(), [{ t: "start", ticket: 3 }]);
		// #43: quota windows reach browsers, but only a gate change reaches the scheduler.
		const quota = (u: number, ok = true) =>
			JSON.stringify({
				t: "status",
				autoStart: false,
				quota: { ok, windows: { five_hour: { utilization: u, resetsAt: 9 } } },
			});
		await relay.runnerMessage(r, quota(0.41));
		assert.equal(changes, 3, "the first quota is a change");
		await relay.runnerMessage(r, quota(0.42));
		assert.equal(changes, 3, "windows only: the scheduler is not told");
		assert.deepEqual(
			b.frames().at(-1),
			runnerFrame(
				[
					view("nova", {
						runnerPub: novaKey.pub,
						autoStart: false,
						quota: {
							ok: true,
							thresholds: DEFAULT_QUOTA_THRESHOLDS,
							windows: { five_hour: { utilization: 0.42, resetsAt: 9 } },
						},
					}),
				],
				"nova",
			),
		);
		await relay.runnerMessage(r, quota(0.42, false));
		assert.equal(changes, 4, "the gate moved");
		relay.runnerClosed(r);
		assert.deepEqual(relay.runnerState("nova"), {
			online: false,
			name: "nova",
			autoStart: false, // as it last said (FOX-178)
		});
		assert.equal(changes, 5);
	});

	test("a runner preparing for a shutdown: browsers get its busy count, it takes no test jobs, and the scheduler hears of the start and the end, not of the count (FOX-262)", async () => {
		const b = new FakePeer();
		relay.browserConnected(b);
		assert.equal(relay.takesTests("nova"), false, "offline");
		const r = await online(novaKey);
		assert.equal(relay.takesTests("nova"), true);
		let changes = 0;
		relay.onRunnerChange = () => changes++;
		const status = (shutdown?: { busy: number }) =>
			relay.runnerMessage(
				r,
				JSON.stringify({ t: "status", autoStart: false, shutdown }),
			);
		await status({ busy: 2 });
		assert.equal(changes, 1);
		assert.equal(relay.takesTests("nova"), false);
		await status({ busy: 0 });
		assert.equal(changes, 1, "the count only");
		const nova = { runnerPub: novaKey.pub, autoStart: false };
		assert.deepEqual(
			b.frames().at(-1),
			runnerFrame([view("nova", { ...nova, shutdown: { busy: 0 } })], "nova"),
		);
		await status();
		assert.equal(changes, 2);
		assert.equal(relay.takesTests("nova"), true);
	});

	test("a runner behind the hub's version: browsers get what it waits for; only pausing for the update keeps test jobs away (FOX-416)", async () => {
		const b = new FakePeer();
		relay.browserConnected(b);
		const r = await online(novaKey);
		let changes = 0;
		relay.onRunnerChange = () => changes++;
		const status = (update?: object) =>
			relay.runnerMessage(
				r,
				JSON.stringify({ t: "status", autoStart: false, update }),
			);
		await status();
		const before = changes;
		await status({ busy: 1 });
		assert.equal(relay.takesTests("nova"), true, "waiting changes nothing");
		const nova = { runnerPub: novaKey.pub, autoStart: false };
		assert.deepEqual(
			b.frames().at(-1),
			runnerFrame([view("nova", { ...nova, update: { busy: 1 } })], "nova"),
		);
		assert.equal(changes, before);
		await status({ busy: 1, pausing: true });
		assert.equal(relay.takesTests("nova"), false);
		assert.equal(changes, before + 1);
		await status();
		assert.equal(relay.takesTests("nova"), true);
	});
});

describe("Relay: runner handshake and pairing", () => {
	const op = JSON.stringify({
		t: "ticket",
		rid: "r1",
		ticket: 1,
		session: "s",
		op: "progress",
		args: {},
	});

	test("unknown key: pending with its code and hint; no slot, no start, no cmd, ticket ops refused", async () => {
		let ops = 0;
		relay.onTicket = () => ops++;
		const b = new FakePeer();
		const conn = relay.browserConnected(b);
		b.take();
		const p = await connect(relay, novaKey, "NOVA (nova)");
		assert.deepEqual(p.take(), [{ t: "auth.state", state: "pending" }]);
		assert.deepEqual(b.take(), [{ t: "runners" }]);
		const { pending, paired } = await relay.runners();
		assert.deepEqual(paired, []);
		assert.equal(pending.length, 1);
		assert.equal(pending[0].pub, novaKey.pub);
		assert.equal(pending[0].name, "NOVA (nova)");
		assert.equal(pending[0].code, await runnerKeyCode(novaKey.pub));
		assert.match(pending[0].code, /^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);

		await relay.runnerMessage(
			p,
			JSON.stringify({ t: "status", autoStart: true }),
		);
		assert.equal(relay.runnerState("nova").online, false);
		assert.equal(relay.toRunner("nova", { t: "start", ticket: 1 }), false);
		const e = env();
		relay.browserMessage(conn, JSON.stringify({ t: "cmd", env: e }));
		await relay.runnerMessage(p, op);
		assert.equal(ops, 0);
		const [res] = p.take();
		assert.equal(res.t, "ticket.result");
		assert.equal(res.ok, false);
		assert.match(String(res.error), /not approved/);
		// No slot: the browser hears at once that nobody can take it (#44).
		assert.deepEqual(b.take(), [
			{
				t: "cmd.error",
				re: e.id,
				error: NO_RUNNER,
			},
		]);

		relay.runnerClosed(p);
		assert.deepEqual((await relay.runners()).pending, []);
	});

	test("approve: the live connection is that runner at once (with the status it sent while pending), under a key-derived id; the record survives", async () => {
		const p = await connect(relay, novaKey);
		p.take();
		await relay.runnerMessage(
			p,
			JSON.stringify({ t: "status", autoStart: false }),
		);
		assert.throws(() => relay.approve(novaKey.pub, ""), /Name/);
		assert.throws(() => relay.approve(rhoKey.pub, "x"), /no pending/);
		const rec = relay.approve(novaKey.pub, "NOVA");
		assert.equal(rec.id, runnerIdOf(novaKey.pub));
		assert.deepEqual(p.take(), [
			{ t: "thresholds", accounts: [] },
			{ t: "auth.state", state: "paired", id: rec.id, name: "NOVA" },
			{ t: "repos", repos: [] },
		]);
		assert.deepEqual(relay.runnerState(rec.id), {
			online: true,
			name: "NOVA",
			autoStart: false,
		});
		const { pending, paired } = await relay.runners();
		assert.deepEqual(pending, []);
		assert.equal(paired.length, 1);
		assert.equal(paired[0].online, true);
		assert.equal(paired[0].name, "NOVA");
		relay.runnerClosed(p);
		assert.equal((await relay.runners()).paired[0].online, false);
		// Reconnecting needs no new approval.
		const again = await connect(relay, novaKey);
		assert.equal(again.take()[1].state, "paired");
		assert.equal(relay.runnerState(rec.id).online, true);
	});

	test("a bad signature, one over another nonce, or a replay from an earlier connection: closed, no slot", async () => {
		store.add(novaKey.pub, "nova", "nova");
		const first = await connect(relay, novaKey);
		first.take();
		relay.runnerClosed(first);

		const tries: ((nonce: string) => Promise<string>)[] = [
			async () => "AAAA",
			async (n) => signRunnerAuth(rhoKey, n), // someone else's key
			async () => signRunnerAuth(novaKey, "another-nonce"),
		];
		// Replay: the signature of an earlier connection's challenge.
		const old = new FakePeer();
		relay.runnerConnected(old);
		await relay.runnerMessage(old, hello(novaKey));
		const oldSig = await signRunnerAuth(novaKey, old.take()[0].nonce as string);
		relay.runnerClosed(old);
		tries.push(async () => oldSig);

		for (const sig of tries) {
			const p = new FakePeer();
			relay.runnerConnected(p);
			await relay.runnerMessage(p, hello(novaKey));
			const nonce = p.take()[0].nonce as string;
			await relay.runnerMessage(
				p,
				JSON.stringify({ t: "auth", sig: await sig(nonce) }),
			);
			assert.equal(p.closed?.code, CLOSE.authFailed);
			assert.equal(relay.runnerState("nova").online, false);
		}
	});

	test("a second auth on the same challenge is not taken", async () => {
		store.add(novaKey.pub, "nova", "nova");
		const p = new FakePeer();
		relay.runnerConnected(p);
		await relay.runnerMessage(p, hello(novaKey));
		const nonce = p.take()[0].nonce as string;
		await relay.runnerMessage(p, JSON.stringify({ t: "auth", sig: "AAAA" }));
		assert.equal(p.closed?.code, CLOSE.authFailed);
		await relay.runnerMessage(
			p,
			JSON.stringify({ t: "auth", sig: await signRunnerAuth(novaKey, nonce) }),
		);
		assert.equal(relay.runnerState("nova").online, false);
	});

	test("a paired key in hello without a signature does not displace the online runner", async () => {
		const real = await online(novaKey);
		const fake = new FakePeer();
		relay.runnerConnected(fake);
		await relay.runnerMessage(fake, hello(novaKey));
		await relay.runnerMessage(fake, JSON.stringify({ t: "auth", sig: "AAAA" }));
		assert.equal(fake.closed?.code, CLOSE.authFailed);
		assert.equal(real.closed, undefined);
		assert.equal(relay.runnerState("nova").online, true);
	});

	test("an unanswered challenge times out", async () => {
		const r = new Relay({ store, handshakeMs: 20 });
		const p = new FakePeer();
		r.runnerConnected(p);
		await r.runnerMessage(p, hello(novaKey));
		await new Promise((res) => setTimeout(res, 50));
		assert.equal(p.closed?.code, CLOSE.handshakeTimeout);
	});

	test(`at most ${MAX_PENDING} pending; the next unknown is closed and not listed; paired runners still come online`, async () => {
		const keys = await Promise.all(
			Array.from({ length: MAX_PENDING + 1 }, () => generateSigningKey()),
		);
		const peers = [];
		for (const k of keys.slice(0, MAX_PENDING))
			peers.push(await connect(relay, k));
		const fifth = await connect(relay, keys[MAX_PENDING]);
		assert.equal(fifth.closed?.code, CLOSE.tooManyPending);
		const listed = (await relay.runners()).pending.map((p) => p.pub);
		assert.equal(listed.length, MAX_PENDING);
		assert.ok(!listed.includes(keys[MAX_PENDING].pub));
		await online(novaKey);
		relay.runnerClosed(peers[0]);
		const again = await connect(relay, keys[MAX_PENDING]);
		assert.equal(again.closed, undefined);
		assert.ok(
			(await relay.runners()).pending.some(
				(p) => p.pub === keys[MAX_PENDING].pub,
			),
		);
	});

	test("the same unknown key reconnecting replaces its own pending entry", async () => {
		const a = await connect(relay, novaKey);
		const b = await connect(relay, novaKey);
		assert.equal(a.closed?.code, CLOSE.replaced);
		assert.equal(b.closed, undefined);
		assert.equal((await relay.runners()).pending.length, 1);
	});

	test("revoke closes that key's connection at once; it comes back pending; others stay", async () => {
		const n = await online(novaKey, "nova");
		const p = await online(rhoKey, "rho");
		relay.revoke(rhoKey.pub);
		assert.equal(p.closed?.code, CLOSE.revoked);
		assert.equal(relay.runnerState("rho").online, false);
		assert.equal(n.closed, undefined);
		assert.equal(relay.runnerState("nova").online, true);
		assert.throws(() => relay.revoke(rhoKey.pub), /no such runner/);
		const back = await connect(relay, rhoKey);
		assert.deepEqual(back.take(), [{ t: "auth.state", state: "pending" }]);
		// Same key can be approved again: the same runner (id) comes back.
		assert.equal(relay.approve(rhoKey.pub, "Rho").id, "rho");
		assert.equal(relay.runnerState("rho").online, true);
	});
});

describe("Relay: any number of runners (FOX-106)", () => {
	test("every record is a runner of its own: approving a third disconnects nobody; the same key's newer connection replaces only its own", async () => {
		const changes: string[] = [];
		relay.onRunnerChange = (id) => changes.push(id);
		const n1 = await online(novaKey, "nova");
		const p1 = await online(rhoKey, "rho");
		const lab = await generateSigningKey();
		const l = await connect(relay, lab, "Lab");
		assert.deepEqual(l.take(), [{ t: "auth.state", state: "pending" }]);
		assert.equal((await relay.runners()).pending[0].name, "Lab");
		const rec = relay.approve(lab.pub, "Lab");
		assert.equal(n1.closed, undefined);
		assert.equal(p1.closed, undefined);
		assert.equal(l.closed, undefined);
		for (const id of ["nova", "rho", rec.id])
			assert.equal(relay.runnerState(id).online, true, id);
		// The Rho's key again: its old connection goes, nobody else's.
		const p2 = await connect(relay, rhoKey);
		assert.deepEqual(p1.closed, {
			code: CLOSE.replaced,
			reason: "replaced by a newer runner connection",
		});
		assert.equal(n1.closed, undefined);
		// The replaced connection's late close does not take the new one down.
		relay.runnerClosed(p1);
		assert.equal(relay.runnerState("rho").online, true);
		relay.runnerClosed(p2);
		assert.equal(relay.runnerState("rho").online, false);
		assert.deepEqual(changes, ["nova", "rho", rec.id, "rho", "rho"]);
	});

	test("names: unique on approve and rename; the pending hint is made unique", async () => {
		await online(novaKey, "nova");
		const lab = await generateSigningKey();
		await connect(relay, lab, "nova");
		assert.equal((await relay.runners()).pending[0].name, "nova-2");
		assert.throws(() => relay.approve(lab.pub, "nova"), /already exists/);
		const rec = relay.approve(lab.pub, "Lab");
		assert.throws(() => relay.rename(rec.id, "nova"), /already exists/);
		const b = new FakePeer();
		relay.browserConnected(b);
		b.take();
		assert.equal(relay.rename(rec.id, "Berry").name, "Berry");
		assert.equal(relay.nameOf(rec.id), "Berry");
		const last = b.frames().at(-1) as { runners: { name: string }[] };
		assert.ok(last.runners.some((r) => r.name === "Berry"));
	});

	test("revoked: offline for good, still listed by name for its tickets, gone from the order", async () => {
		await online(novaKey, "nova");
		await online(rhoKey, "rho");
		relay.revoke(rhoKey.pub);
		assert.deepEqual(relay.runnerState("rho"), {
			online: false,
			name: "rho",
			revoked: true,
		});
		assert.equal(relay.schedulingState("rho").offSince, undefined);
		assert.deepEqual(store.order(), ["nova"]);
		const b = new FakePeer();
		relay.browserConnected(b);
		assert.deepEqual(b.take(), [
			runnerFrame(
				[
					view("nova", { runnerPub: novaKey.pub }),
					view("rho", { online: false, revoked: true }),
				],
				"nova",
			),
		]);
	});

	test("browser cmds go to their target runner (absent = auto, the owner's order, FOX-59); a missing one is a cmd.error, not a drop (#44)", async () => {
		store.add(novaKey.pub, "nova", "nova");
		const p = await online(rhoKey, "rho");
		const b = new FakePeer();
		const conn = relay.browserConnected(b);
		b.take();
		const send = (to?: string) => {
			const e = env();
			relay.browserMessage(
				conn,
				JSON.stringify({ t: "cmd", env: e, ...(to && { to }) }),
			);
			return e;
		};
		const e1 = send("nova");
		assert.deepEqual(p.take(), []);
		assert.deepEqual(b.take(), [
			{ t: "cmd.error", re: e1.id, error: "nova is offline" },
		]);
		send();
		assert.equal(p.take().length, 1, "no target: the only one online");
		send("rho");
		assert.equal(p.take().length, 1);
		const n = await online(novaKey, "nova");
		b.take();
		send();
		send("nova");
		assert.equal(n.take().length, 2);
		assert.deepEqual(p.take(), []);
		// A target that is no runner id is dropped by the parser.
		send("Not an id");
		assert.deepEqual([...n.take(), ...p.take(), ...b.take()], []);
	});

	test("auto goes to the first runner online in the owner's order, kept in the store; default by approval (#44)", async () => {
		store.add(novaKey.pub, "nova", "nova");
		store.add(rhoKey.pub, "rho", "rho");
		assert.deepEqual(store.order(), ["nova", "rho"]);
		const b = new FakePeer();
		const conn = relay.browserConnected(b);
		const auto = () => {
			const e = env();
			relay.browserMessage(
				conn,
				JSON.stringify({ t: "cmd", env: e, to: "auto" }),
			);
			return e;
		};
		b.take();
		const e0 = auto();
		assert.deepEqual(b.take(), [
			{
				t: "cmd.error",
				re: e0.id,
				error: NO_RUNNER,
			},
		]);
		const p = await online(rhoKey, "rho");
		auto();
		assert.equal(p.take().length, 1, "NOVA offline: the Rho");
		const n = await online(novaKey, "nova");
		auto();
		assert.equal(n.take().length, 1, "NOVA first");
		assert.deepEqual(p.take(), []);
		b.take();
		assert.deepEqual(relay.setOrder(["rho", "nova"]), ["rho", "nova"]);
		assert.deepEqual(
			b.take().map((f) => [f.t, f.pick]),
			[
				["runners", undefined],
				["runner", "rho"],
			],
			"browsers reload the list and get the new pick",
		);
		assert.deepEqual(store.order(), ["rho", "nova"]);
		assert.deepEqual((await relay.runners()).order, ["rho", "nova"]);
		auto();
		assert.equal(p.take().length, 1, "Rho first now");
		assert.deepEqual(n.take(), []);
		for (const bad of [["rho", "rho"], ["nova", "Not an id"], "nova", null])
			assert.throws(() => relay.setOrder(bad), /once/);
		assert.deepEqual(store.order(), ["rho", "nova"]);
		// One left out goes after the ones named.
		assert.deepEqual(relay.setOrder(["nova"]), ["nova", "rho"]);
	});

	test("start goes to the named runner; ticket ops say which runner sent them", async () => {
		const from: string[] = [];
		relay.onTicket = (f, id) => {
			from.push(`${f.op}@${id}`);
			return {};
		};
		const n = await online(novaKey, "nova");
		const p = await online(rhoKey, "rho");
		assert.equal(relay.toRunner("rho", { t: "start", ticket: 7 }), true);
		assert.deepEqual(p.take(), [{ t: "start", ticket: 7 }]);
		assert.deepEqual(n.take(), []);
		const op = (o: string) =>
			JSON.stringify({
				t: "ticket",
				rid: "r",
				ticket: 7,
				session: "s",
				op: o,
				args: {},
			});
		await relay.runnerMessage(p, op("start"));
		await relay.runnerMessage(n, op("progress"));
		assert.deepEqual(from, ["start@rho", "progress@nova"]);
	});

	test("a runner paused when it went away stays paused, so nothing waits for it; one that was not says nothing (FOX-178)", async () => {
		store.add(rhoKey.pub, "rho", "rho");
		for (const autoStart of [false, true]) {
			const p = await online(rhoKey, "rho");
			await relay.runnerMessage(p, JSON.stringify({ t: "status", autoStart }));
			relay.runnerClosed(p);
			assert.equal(
				relay.runnerState("rho").autoStart,
				autoStart ? undefined : false,
			);
			const wait = graceWait(
				T(1, "ready"),
				(id, a) => relay.schedulingState(id, a),
				[],
				[{ runner: "rho" }, { runner: "nova" }],
			);
			assert.equal(wait, autoStart ? "rho" : undefined);
		}
	});

	test("browsers see every recorded runner: online, auto-start, quota, env, its key", async () => {
		const b = new FakePeer();
		relay.browserConnected(b);
		assert.deepEqual(b.take(), [runnerFrame([])]);
		store.add(rhoKey.pub, "rho", "rho");
		const b2 = new FakePeer();
		relay.browserConnected(b2);
		assert.deepEqual(b2.take(), [
			runnerFrame([view("rho", { online: false })]),
		]);
		const p = await online(rhoKey, "rho");
		const resetsAt = Date.now() + 3600_000;
		const status = {
			t: "status",
			autoStart: true,
			// A pause still ahead: the frame carries the gate as the hub judges
			// it (FOX-56), and one past its reset would read as open.
			quota: {
				ok: false,
				resetsAt,
				reason: "five_hour",
				windows: { five_hour: { utilization: 0.9, resetsAt } },
			},
			env: { repos: { "other-repo": "not a git repo" } },
		};
		await relay.runnerMessage(p, JSON.stringify(status));
		const { t: _t, ...rhoState } = status;
		assert.deepEqual(relay.runnerState("rho"), {
			online: true,
			name: "rho",
			...rhoState,
		});
		// Its key too, for the page to pin (#44).
		const runnerPub = rhoKey.pub;
		const judged = {
			...rhoState,
			quota: { ...status.quota, thresholds: DEFAULT_QUOTA_THRESHOLDS },
		};
		assert.deepEqual(b2.frames(), [
			runnerFrame([view("rho", { runnerPub })], "rho"),
			runnerFrame([view("rho", { runnerPub, ...judged })], "rho"),
		]);
	});
});

describe("new chats (FOX-121)", () => {
	test("auto and the frame's pick skip a runner with chat off; one named is refused; other commands and ticket starts still reach it", async () => {
		const p = await online(rhoKey, "rho");
		const b = new FakePeer();
		const conn = relay.browserConnected(b);
		b.take();
		const send = (body: Record<string, unknown>, to?: string) => {
			const e = { ...env("session.create"), body };
			relay.browserMessage(
				conn,
				JSON.stringify({ t: "cmd", env: e, ...(to && { to }) }),
			);
			return e;
		};
		relay.setCaps("rho", { chat: false });
		assert.equal(b.raw.at(-1)?.pick, undefined);
		const e1 = send({ cwd: "/x", prompt: "hi" });
		assert.deepEqual(b.take().at(-1), {
			t: "cmd.error",
			re: e1.id,
			error: "No online runner takes new chats",
		});
		const e2 = send({ cwd: "/x", prompt: "hi" }, "rho");
		assert.deepEqual(b.take(), [
			{ t: "cmd.error", re: e2.id, error: "rho does not take new chats" },
		]);
		assert.deepEqual(p.take(), []);
		send({ cwd: "/x", prompt: "Start.", ticket: 3 }, "rho");
		relay.browserMessage(conn, JSON.stringify({ t: "cmd", env: env() }));
		assert.equal(p.take().length, 2);
		const n = await online(novaKey, "nova");
		store.setOrder(["rho", "nova"]);
		relay.setCaps("rho", { tickets: false });
		assert.equal(b.raw.at(-1)?.pick, "nova");
		send({ cwd: "/x", prompt: "hi" });
		assert.equal(n.take().length, 1);
		assert.deepEqual(p.take(), []);
	});
});

describe("new chats and the repos a runner handles (FOX-167)", () => {
	test("auto prefers a runner that handles the cwd's repo, else any with chat on; one named is not refused for its repo, but Write with agent is", async () => {
		const repos = [{ name: "win-app", path: "work/win-app" }];
		const r = new Relay({ store, repos: () => repos as never });
		store.add(rhoKey.pub, "rho", "rho");
		store.add(novaKey.pub, "nova", "nova");
		const rho = await connect(r, rhoKey);
		const nova = await connect(r, novaKey);
		store.setOrder(["rho", "nova"]);
		const b = new FakePeer();
		const conn = r.browserConnected(b);
		const send = (body: Record<string, unknown>, to?: string) => {
			const e = { ...env("session.create"), body };
			r.browserMessage(
				conn,
				JSON.stringify({ t: "cmd", env: e, ...(to && { to }) }),
			);
			return e;
		};
		// Status frames to the runners are not commands.
		const cmds = (q: FakePeer) => q.take().filter((f) => f.t === "cmd").length;
		const sent = () => [cmds(rho), cmds(nova)];
		r.setSettings("rho", { repos: { "win-app": false } });
		send({ cwd: "work/win-app", prompt: "hi" });
		assert.deepEqual(sent(), [0, 1], "auto: NOVA handles it");
		r.setSettings("nova", { repos: { "win-app": false } });
		send({ cwd: "work/win-app", prompt: "hi", planner: true });
		assert.deepEqual(sent(), [1, 0], "auto: nobody handles it, the first");
		b.take();
		send({ cwd: "work/win-app", prompt: "hi" }, "rho");
		assert.deepEqual(sent(), [1, 0], "named: not refused");
		const w = send(
			{ cwd: "work/win-app", prompt: "hi", deployScript: true },
			"rho",
		);
		assert.deepEqual(sent(), [0, 0]);
		assert.deepEqual(b.take().at(-1), {
			t: "cmd.error",
			re: w.id,
			error: "rho does not handle win-app",
		});
	});
});

describe("agents that draw (FOX-217)", () => {
	test("Draw is only for kinds that can; drawAgents follows the owner's order", async () => {
		store.add(novaKey.pub, "NOVA", "nova");
		const p = await connect(relay, novaKey);
		const agent = (id: string, kind: string) => ({ id, kind });
		await relay.runnerMessage(
			p,
			JSON.stringify({
				t: "status",
				autoStart: false,
				agents: [
					agent("claude", "claude"),
					agent("grok-1", "grok"),
					agent("grok-2", "grok"),
					agent("grok-3", "grok"),
				],
			}),
		);
		assert.deepEqual(relay.drawAgents("nova"), []);
		assert.throws(
			() => relay.setAgent("nova", "claude", { draw: true }),
			/a claude agent cannot draw/,
		);
		for (const id of ["grok-1", "grok-2"])
			relay.setAgent("nova", id, { draw: true });
		relay.setAgent("nova", "grok-3", { art: true });
		assert.deepEqual(relay.drawAgents("nova"), ["grok-1", "grok-2"]);
		relay.setAgentOrder(
			["grok-2", "claude", "grok-1", "grok-3"].map((a) => ({
				runner: "nova",
				agent: a,
			})),
		);
		assert.deepEqual(relay.drawAgents("nova"), ["grok-2", "grok-1"]);
		assert.deepEqual(relay.drawAgents("rho"), []);
	});
});
