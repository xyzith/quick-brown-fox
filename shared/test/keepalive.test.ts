import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { Keepalive, RUNNER_DEAD_MS, RUNNER_PING_MS } from "../src/keepalive.ts";

/**
 * Moves the mocked clock on, 1 ms at a time: a single tick(ms) would run
 * every timer due in it with Date.now() already at the end.
 */
function pass(ms: number) {
	for (let i = 0; i < ms; i++) mock.timers.tick(1);
}

describe("Keepalive", () => {
	beforeEach(() =>
		mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] }),
	);
	afterEach(() => mock.timers.reset());

	test("pings on an interval and stays alive while frames arrive", () => {
		let pings = 0;
		let dead = 0;
		const k = new Keepalive({
			intervalMs: 20,
			deadMs: 70,
			ping: () => {
				pings++;
				k.seen();
			},
			dead: () => dead++,
		});
		k.start();
		pass(200);
		k.stop();
		assert.ok(pings >= 5, `pings=${pings}`);
		assert.equal(dead, 0);
	});

	test("declares the link dead once, after deadMs of silence", () => {
		let dead = 0;
		const k = new Keepalive({
			intervalMs: 20,
			deadMs: 70,
			ping: () => {},
			dead: () => dead++,
		});
		k.start();
		pass(40);
		assert.equal(dead, 0);
		pass(160);
		assert.equal(dead, 1);
		k.stop();
	});

	test("a runner notices a half-open link within 20 s, whenever it goes dead (FOX-276)", () => {
		for (const deadAt of [100, RUNNER_PING_MS / 2, RUNNER_PING_MS - 100]) {
			let open = true;
			let dead = 0;
			const k = new Keepalive({
				intervalMs: RUNNER_PING_MS,
				deadMs: RUNNER_DEAD_MS,
				ping: () => open && k.seen(),
				dead: () => dead++,
			});
			k.start();
			pass(RUNNER_PING_MS + deadAt);
			open = false;
			// One second of the 20 is the wait before it connects again.
			pass(19_000);
			assert.equal(dead, 1, `dead ${deadAt} ms into a ping interval`);
			k.stop();
		}
	});

	test("a slow tick (throttled tab) is not mistaken for silence", () => {
		let dead = 0;
		const k = new Keepalive({
			intervalMs: 100,
			deadMs: 60,
			ping: () => setTimeout(() => k.seen(), 5),
			dead: () => dead++,
		});
		k.start();
		pass(450);
		k.stop();
		assert.equal(dead, 0);
	});

	test("stop() ends pings", () => {
		let pings = 0;
		const k = new Keepalive({
			intervalMs: 10,
			deadMs: 1000,
			ping: () => pings++,
			dead: () => {},
		});
		k.start();
		pass(35);
		k.stop();
		const n = pings;
		pass(50);
		assert.equal(pings, n);
	});
});
