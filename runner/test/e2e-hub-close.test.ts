/**
 * FOX-82: the hub app's close() (what createApp returns) stops the hub's own
 * timers: the relay's periodic status check, the scheduler's periodic
 * re-run and the daily test's timer. A real hub from startHub on loopback
 * with short periods; a browser WebSocket on /admin/ws behind the fake
 * Access login, and a runner peer handed to the relay directly (its key
 * paired in the RunnerStore). The stores are the test's own: close() must
 * not close them, and closing them after close() must leave no timer that
 * reads them (checked in a child process, so a late error cannot land on
 * another test).
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { generateSigningKey, type SigningKey } from "@fox/shared";
import WebSocket from "ws";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import { onlineNova, T } from "../../hub/test/fixtures/relay.ts";
import { TEST_REPOS } from "../../shared/test/fixtures/repos.ts";
import { ownerHeaders } from "./fixtures/access.ts";
import { startHub, type TestHub } from "./fixtures/hub.ts";
import { run, sleep, waitFor } from "./fixtures/util.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const PERIOD = 40;
const RETRY = 60_000;

/** A ready ticket only the scheduler sees (no authorization needed for a start frame). */
const READY = T(1, "ready", "2026-01-01T00:00:00Z");

/** The scheduler's and the start check's view: one ready ticket. */
class OneReady extends TicketStore {
	scheduled() {
		return [READY];
	}
	list() {
		return [READY];
	}
}

let tmp: string;
before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-fox82-"));
});
after(() => rm(tmp, { recursive: true, force: true }));

/** `k` online as nova, then a status with auto-start on. */
async function pairRunner(hub: TestHub, k: SigningKey) {
	const p = await onlineNova(hub.relay, k);
	await hub.relay.runnerMessage(
		p,
		JSON.stringify({ t: "status", autoStart: true }),
	);
	return p;
}

/** The owner's browser on /admin/ws: the `{t:"runner"}` frames it got. */
async function browser(hub: TestHub) {
	const ws = new WebSocket(`${hub.base}/admin/ws`, {
		headers: await ownerHeaders(),
	});
	const frames: Record<string, unknown>[] = [];
	ws.on("message", (d) => {
		const f = JSON.parse(String(d));
		if (f.t === "runner") frames.push(f);
	});
	await new Promise((ok, fail) => {
		ws.once("open", ok);
		ws.once("error", fail);
	});
	await waitFor(() => frames.length > 0, "the first status frame");
	return { ws, frames };
}

describe("the hub app's close() (FOX-82)", () => {
	test("after close() a browser gets no more status frames from the periodic check and the scheduler's periodic re-run sends no start frame [FOX-82 AC1]", async () => {
		let now = Date.now();
		const runners = new RunnerStore(":memory:");
		const key = await generateSigningKey();
		runners.add(key.pub, "nova", "nova");
		const hub = await startHub({
			runners,
			tickets: new OneReady(":memory:", undefined, TEST_REPOS),
			repos: TEST_REPOS,
			scheduleMs: PERIOD,
			now: () => now,
			log: () => {},
		});
		const b = await browser(hub);
		try {
			const r = await pairRunner(hub, key);
			const starts = () => r.sent.filter((f) => f.t === "start").length;
			await waitFor(() => starts() === 1, "the first start frame");

			// Control: the periodic paths are live before close().
			const seen = b.frames.length;
			runners.setOrder(["rho", "nova"]); // behind the relay's back
			await waitFor(
				() => b.frames.length > seen,
				"the periodic check sends the changed status",
			);
			now += RETRY + 1;
			await waitFor(
				() => starts() === 2,
				"the periodic re-run asks again after the retry",
			);

			hub.made.close();
			// A frame the hub sent just before close() may still be on the wire
			// (a loaded Rho is slow to deliver it).
			await sleep(PERIOD * 5);
			const frames = b.frames.length;
			const sent = starts();
			runners.setOrder(["nova", "rho"]);
			now += RETRY + 1;
			await sleep(PERIOD * 6);
			assert.equal(b.frames.length, frames, "no status frame after close()");
			assert.equal(starts(), sent, "no start frame after close()");
		} finally {
			b.ws.close();
			hub.server.close();
		}
	});

	test("close() then closing the RunnerStore, TicketStore and DailyStore it was given, with short periods and the clock past the daily time, raises nothing [FOX-82 AC2]", async () => {
		const dir = await mkdtemp(join(tmp, "ac2-"));
		const url = (f: string) => pathToFileURL(join(ROOT, f)).href;
		const script = join(dir, "close-stores.mjs");
		await writeFile(
			script,
			[
				`import { join } from "node:path";`,
				`import { DailyStore } from ${JSON.stringify(url("hub/src/daily.ts"))};`,
				`import { RunnerStore } from ${JSON.stringify(url("hub/src/runners.ts"))};`,
				`import { TicketStore } from ${JSON.stringify(url("hub/src/tickets.ts"))};`,
				`import { TEST_REPOS } from ${JSON.stringify(url("shared/test/fixtures/repos.ts"))};`,
				`import { startHub } from ${JSON.stringify(url("runner/test/fixtures/hub.ts"))};`,
				`const dir = ${JSON.stringify(dir)};`,
				"const pause = (ms) => new Promise((r) => setTimeout(r, ms));",
				`const runners = new RunnerStore(join(dir, "hub.db"));`,
				`const tickets = new TicketStore(join(dir, "tickets.db"), undefined, TEST_REPOS);`,
				`const daily = new DailyStore(join(dir, "daily.db"));`,
				`daily.setSettings({ runner: "nova", time: "03:00" });`,
				"let now = Date.now();",
				"const hub = await startHub({",
				"\trunners, tickets, daily, repos: TEST_REPOS,",
				`\tscheduleMs: ${PERIOD}, dailyMs: ${PERIOD},`,
				"\tnow: () => now, log: () => {},",
				"});",
				`await pause(${PERIOD * 4});`,
				"hub.made.close();",
				"runners.close();",
				"tickets.close();",
				"daily.close();",
				"// Past the next daily time: a live daily timer would read its store.",
				"now += 2 * 24 * 3600_000;",
				`await pause(${PERIOD * 8});`,
				"hub.server.close();",
				`console.log("clean");`,
			].join("\n"),
		);
		const {
			code,
			stdout: out,
			stderr: err,
		} = await run(process.execPath, ["--import", "tsx", script], {
			cwd: join(ROOT, "runner"),
		});
		assert.doesNotMatch(err, /database is not open/);
		assert.equal(code, 0, `exit 0 with no unhandled error:\n${err}`);
		// Warnings (SQLite is experimental, no built web dir) are fine; errors are not.
		assert.doesNotMatch(err, /^\w*Error\b|uncaught|unhandled/im);
		assert.match(out, /clean/);
	});

	test("close() a second time does not throw, with and without a ticket store (scheduler) [FOX-82 AC3]", async () => {
		for (const tickets of [
			new TicketStore(":memory:", undefined, TEST_REPOS),
			undefined,
		]) {
			const hub = await startHub({
				tickets,
				repos: TEST_REPOS,
				scheduleMs: PERIOD,
				dailyMs: PERIOD,
				log: () => {},
			});
			try {
				hub.made.close();
				assert.doesNotThrow(() => hub.made.close());
			} finally {
				hub.server.close();
			}
		}
	});
});
