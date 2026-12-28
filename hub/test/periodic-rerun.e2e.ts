/**
 * FOX-77: no rearm timers. The scheduler and the relay re-run what changes
 * by time alone (a quota reset, an offline grace, a held place, a pin's
 * retry) on one 30-second interval, and nothing else wakes them.
 *
 * The clock: the hub clock is the `now` option the test moves, and only
 * setInterval is mocked (node:test mock.timers), so the periodic re-run is
 * the only thing that fires. A timer set for a moment (setTimeout) is real
 * and far away, so it cannot stand in for the re-run. No interval option is
 * passed: the default period is the 30 seconds the ticket asks for.
 *
 * Not a *.test.ts: only .fox/test-e2e runs it.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type AgentRef,
	generateSigningKey,
	HOLD_MS,
	OFFLINE_GRACE_MS,
	type RunnerId,
	type RunnerState,
	type Ticket,
} from "@fox/shared";
import { refs } from "../../shared/test/fixtures/refs.ts";
import { TEST_REPOS } from "../../shared/test/fixtures/repos.ts";
import { Relay } from "../src/relay.ts";
import { RunnerStore } from "../src/runners.ts";
import { Scheduler } from "../src/scheduler.ts";
import { FakePeer, onlineNova, T } from "./fixtures/relay.ts";

const HUB = fileURLToPath(new URL("../", import.meta.url));
const PERIOD = 30_000;
const BASE = Date.parse("2026-06-01T12:00:00Z");

const on: RunnerState = { online: true, autoStart: true };
const off: RunnerState = { online: false };

/**
 * A scheduler on a hub clock at BASE with setInterval mocked; `step(ms)`
 * moves the clock and the interval together. Closed after the test.
 */
function world(
	t: TestContext,
	o: {
		tickets: () => readonly Ticket[];
		runner: (id: RunnerId) => RunnerState;
		order?: () => readonly AgentRef[];
		graceMs?: number;
		retryMs?: number;
		ok?: () => boolean;
	},
) {
	t.mock.timers.enable({ apis: ["setInterval"] });
	let now = BASE;
	const sent: [RunnerId, number][] = [];
	const s = new Scheduler({
		tickets: o.tickets,
		runner: o.runner,
		order: o.order ?? (() => refs("nova", "rho")),
		limits: () => ({ nova: 1, rho: 1 }),
		repos: TEST_REPOS,
		graceMs: o.graceMs,
		retryMs: o.retryMs,
		send: (to, f) => {
			if (o.ok && !o.ok()) return false;
			sent.push([to, f.ticket]);
			return true;
		},
		now: () => now,
	});
	t.after(() => s.close());
	s.start();
	return {
		s,
		sent,
		step(ms: number) {
			now += ms;
			t.mock.timers.tick(ms);
		},
	};
}

describe("scheduler: one periodic re-run instead of timers for moments (FOX-77)", () => {
	test("a ticket held up by its runner's quota pause is started by the first periodic re-run after the reset, with no event [FOX-77 AC1]", (t) => {
		const resetsAt = BASE + 45_000;
		const w = world(t, {
			tickets: () => [T(1, "ready")],
			runner: (id) =>
				id === "nova"
					? {
							...on,
							quota: { ok: false, resetsAt, reason: "five_hour" },
						}
					: off,
		});
		assert.equal(w.s.evaluate(), undefined, "paused: nobody");
		w.step(PERIOD);
		assert.deepEqual(w.sent, [], "a re-run before the reset starts nothing");
		w.step(PERIOD); // T + 15s: the next re-run after the reset
		assert.deepEqual(w.sent, [["nova", 1]]);
	});

	test("an offline runner's grace ends at T: the first periodic re-run after T hands the ticket to the next runner, with no event [FOX-77 AC2]", (t) => {
		const graceEnds = BASE + 45_000;
		const w = world(t, {
			tickets: () => [T(1, "ready")],
			runner: (id) =>
				id === "nova"
					? { online: false, offSince: graceEnds - OFFLINE_GRACE_MS }
					: on,
		});
		assert.equal(w.s.evaluate(), undefined, "NOVA within its grace");
		w.step(PERIOD);
		assert.deepEqual(w.sent, [], "still within the grace");
		w.step(PERIOD);
		assert.deepEqual(w.sent, [["rho", 1]]);
	});

	test("a blocked ticket's held place ends at T: the first periodic re-run after T gives that runner's place to another ready ticket [FOX-77 AC3]", (t) => {
		const holdEnds = BASE + 45_000;
		const held: Ticket = {
			...T(1, "blocked"),
			ranOn: "nova",
			blocker: {
				at: new Date(holdEnds - HOLD_MS).toISOString(),
				by: "sess",
				where: "w",
				tried: "",
				need: "n",
			},
		};
		const w = world(t, {
			tickets: () => [held, T(2, "ready")],
			runner: (id) => (id === "nova" ? on : off),
		});
		assert.equal(w.s.evaluate(), undefined, "NOVA's one place is held");
		w.step(PERIOD);
		assert.deepEqual(w.sent, [], "still held");
		w.step(PERIOD);
		assert.deepEqual(w.sent, [["nova", 2]]);
	});

	test("a ticket pinned to a runner that went offline: its retry ends at T and the first periodic re-run after T drops the pin and starts it on another runner [FOX-77 AC4]", (t) => {
		let rho: RunnerState = on;
		const w = world(t, {
			tickets: () => [T(1, "ready")],
			runner: (id) => (id === "rho" ? rho : on),
			order: () => refs("rho", "nova"),
			graceMs: 0,
			retryMs: 45_000,
		});
		assert.equal(w.s.evaluate(), 1);
		assert.deepEqual(w.sent, [["rho", 1]], "asked of the Rho: pinned to it");
		rho = off;
		assert.equal(w.s.runnerChanged("rho"), undefined, "a blip: kept");
		w.step(PERIOD);
		assert.deepEqual(w.sent, [["rho", 1]], "within the retry: nobody else");
		w.step(PERIOD); // the retry ended at BASE + 45s
		assert.deepEqual(w.sent, [
			["rho", 1],
			["nova", 1],
		]);
	});

	test("close stops the periodic re-run, and the interval never holds the Node process open [FOX-77 AC5]", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		let evaluations = 0;
		const s = new Scheduler({
			tickets: () => {
				evaluations++;
				return [];
			},
			runner: () => off,
			send: () => false,
		});
		s.start();
		t.mock.timers.tick(PERIOD);
		assert.equal(evaluations, 1, "the re-run evaluates every 30s");
		s.close();
		t.mock.timers.tick(10 * PERIOD);
		assert.equal(evaluations, 1, "nothing after close");

		// A process whose only work is a started scheduler ends by itself.
		const code = [
			'import { Scheduler } from "./src/scheduler.ts";',
			"const s = new Scheduler({ tickets: () => [], runner: () => ({ online: false }), send: () => false });",
			"s.start();",
			'console.log("started");',
		].join("\n");
		const child = spawn(
			process.execPath,
			["--import", "tsx", "--input-type=module", "-e", code],
			{ cwd: HUB, stdio: ["ignore", "pipe", "pipe"] },
		);
		let out = "";
		child.stdout.on("data", (d) => {
			out += d;
		});
		child.stderr.on("data", (d) => {
			out += d;
		});
		let hang: NodeJS.Timeout | undefined;
		const exited = await Promise.race([
			new Promise<number | null>((r) => child.once("exit", r)),
			new Promise<"hung">((r) => {
				hang = setTimeout(() => r("hung"), 20_000);
			}),
		]);
		clearTimeout(hang);
		if (exited === "hung") child.kill("SIGKILL");
		assert.equal(exited, 0, `the child exits by itself: ${out}`);
		assert.match(out, /started/);
	});
});

describe("relay: the browsers' runner status re-checked periodically (FOX-77)", () => {
	test("past a quota reset at T the next periodic re-run sends browsers the new runner status frame; a re-run with nothing changed sends none [FOX-77 AC6]", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		let now = BASE;
		const step = (ms: number) => {
			now += ms;
			t.mock.timers.tick(ms);
		};
		const store = new RunnerStore(":memory:");
		const key = await generateSigningKey();
		store.add(key.pub, "nova", "nova");
		const relay = new Relay({ store, now: () => now });
		const b = new FakePeer();
		relay.browserConnected(b);
		const r = await onlineNova(relay, key);
		const resetsAt = BASE + 45_000;
		await relay.runnerMessage(
			r,
			JSON.stringify({
				t: "status",
				autoStart: true,
				quota: {
					ok: false,
					resetsAt,
					reason: "five_hour",
					// The hub judges by the use, over its default 80% here.
					windows: { five_hour: { utilization: 0.9, resetsAt } },
				},
			}),
		);
		const quotaOkIn = (f: Record<string, unknown> | undefined) =>
			(f?.runners as { quota?: { ok: boolean } }[] | undefined)?.[0]?.quota?.ok;
		const before = b.take().at(-1);
		assert.equal(before?.t, "runner");
		assert.equal(quotaOkIn(before), false, "paused before the reset");
		step(PERIOD);
		assert.deepEqual(b.take(), [], "nothing changed: no frame");
		step(PERIOD); // past the reset
		const sent = b.take();
		assert.equal(sent.length, 1, JSON.stringify(sent));
		assert.equal(sent[0]?.t, "runner");
		assert.notDeepEqual(sent[0], before);
		assert.equal(quotaOkIn(sent[0]), true, "the gate opened");
		step(PERIOD);
		step(PERIOD);
		assert.deepEqual(b.take(), [], "nothing changed since: no frame");
		relay.runnerClosed(r);
	});

	test("a standby whose offMs alone grows is no change: the periodic re-run sends no frame [FOX-77 AC6]", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		let now = BASE;
		const step = (ms: number) => {
			now += ms;
			t.mock.timers.tick(ms);
		};
		const store = new RunnerStore(":memory:");
		const nova = await generateSigningKey();
		const rho = await generateSigningKey();
		store.add(nova.pub, "nova", "nova");
		store.add(rho.pub, "rho", "rho");
		const relay = new Relay({ store, now: () => now });
		t.after(() => relay.close());
		const b = new FakePeer();
		relay.browserConnected(b);
		// NOVA paired but offline (within its grace): the Rho stands by.
		const r = await onlineNova(relay, rho);
		await relay.runnerMessage(
			r,
			JSON.stringify({ t: "status", autoStart: true, quota: { ok: true } }),
		);
		const before = b.take().at(-1) as {
			runners?: { id: string; standby?: unknown }[];
		};
		assert.ok(
			before?.runners?.find((x) => x.id === "rho")?.standby,
			JSON.stringify(before),
		);
		step(PERIOD);
		step(PERIOD);
		assert.deepEqual(b.take(), [], "only offMs grew: no frame");
		relay.runnerClosed(r);
	});
});

/** Every file under `dir`, recursively. */
function filesUnder(dir: string): string[] {
	return readdirSync(dir).flatMap((f) => {
		const p = join(dir, f);
		return statSync(p).isDirectory() ? filesUnder(p) : [p];
	});
}

test("hub/src/timer.ts is gone, and neither hub/src nor hub/web/src has rearm or a 2 ** 31 - 1 timer cap [FOX-77 AC9]", () => {
	assert.equal(existsSync(join(HUB, "src/timer.ts")), false, "timer.ts");
	const cap = /2\s*\*\*\s*31\s*-\s*1/;
	const hits: string[] = [];
	for (const dir of ["src", "web/src"])
		for (const file of filesUnder(join(HUB, dir))) {
			if (!/\.(ts|js|mjs)$/.test(file)) continue;
			readFileSync(file, "utf8")
				.split("\n")
				.forEach((line, i) => {
					if (/rearm/i.test(line) || cap.test(line))
						hits.push(`${file.slice(HUB.length)}:${i + 1}: ${line.trim()}`);
				});
		}
	assert.deepEqual(hits, []);
});
