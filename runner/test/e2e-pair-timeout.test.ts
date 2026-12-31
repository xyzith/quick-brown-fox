/**
 * A pairing request nobody answers for ten minutes is over on both sides
 * (FOX-346). No test waits that long: while one runs, timers of about ten
 * minutes are held, here (hub and runner run in this process) and in the
 * page, and the test fires them.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, test } from "node:test";
import type { JSHandle, Page } from "playwright";
import { pair } from "../src/pair-cli.ts";
import { controlSocket } from "../src/paths.ts";
import { ownerHeaders } from "./fixtures/access.ts";
import { closeBrowser, openAdmin } from "./fixtures/browser.ts";
import {
	type FinishWorld,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { eventually } from "./fixtures/usage.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

const DEVICE = "Pair timeout browser";

interface Terminal {
	/** The lines it printed. */
	said: string[];
	/** `fox-runner pair` ended. */
	closed: boolean;
	paired(): boolean;
	request(): Promise<unknown>;
	type(code: string): void;
}

type HeldTimers = ReturnType<typeof holdLongTimers>;

/**
 * From now on a setTimeout of 9 to 11 minutes also runs when `fire` is called;
 * every other timer is left alone. Runs here and, serialized, in the page: it
 * may use nothing outside itself.
 */
function holdLongTimers() {
	const realSet = globalThis.setTimeout;
	const realClear = globalThis.clearTimeout;
	const held = new Map<unknown, () => void>();
	globalThis.setTimeout = new Proxy(realSet, {
		apply(target, self, args) {
			const id = Reflect.apply(target, self, args);
			const [run, ms, ...rest] = args;
			if (ms >= 9 * 60_000 && ms <= 11 * 60_000)
				held.set(id, () => run(...rest));
			return id;
		},
	});
	globalThis.clearTimeout = new Proxy(realClear, {
		apply(target, self, args) {
			held.delete(args[0]);
			return Reflect.apply(target, self, args);
		},
	});
	return {
		/** The ten minutes are over: runs what is held (maybe nothing). */
		fire() {
			for (const [id, run] of [...held]) {
				globalThis.clearTimeout(id as number);
				run();
			}
		},
		restore() {
			for (const id of held.keys()) realClear(id as number);
			globalThis.setTimeout = realSet;
			globalThis.clearTimeout = realClear;
		},
	};
}

let w: FinishWorld;
let admin: Awaited<ReturnType<typeof openAdmin>> | undefined;
let page: Page;
let runnerTimers: HeldTimers | undefined;
let pageTimers: JSHandle<HeldTimers>;
let terminals: Terminal[] = [];

before(() => finishSetup("fox-e2e-pair-timeout-", { web: true }));

beforeEach(async () => {
	w = await finishWorld();
	await finishRunner(w, "nova");
	admin = await openAdmin(w.http, ownerHeaders);
	page = admin.page;
	page.setDefaultTimeout(5000);
	await page
		.locator("fox-pair")
		.getByRole("button", { name: "Pair", exact: true, disabled: false })
		.waitFor();
	runnerTimers = holdLongTimers();
	pageTimers = await page.evaluateHandle(holdLongTimers);
});

afterEach(async () => {
	runnerTimers?.restore();
	runnerTimers = undefined;
	await closeTerminals();
	await admin?.context.close();
	admin = undefined;
	await finishTeardown();
});

after(closeBrowser);

/**
 * A terminal a failed test left waiting would keep this process alive: a new
 * pairing window makes the runner close the one before it.
 */
async function closeTerminals() {
	const open = terminals.filter((t) => !t.closed);
	terminals = [];
	if (!open.length) return;
	const sock = createConnection(controlSocket(w.paths.nova));
	sock.write(`${JSON.stringify({ t: "pair" })}\n`);
	await waitFor(() => open.every((t) => t.closed), "the terminals close", 5000);
	sock.destroy();
}

/** The terminal running `fox-runner pair`; `type` answers its oldest question. */
async function terminal(): Promise<Terminal> {
	const said: string[] = [];
	const asked: ((code: string) => void)[] = [];
	const t: Terminal = {
		said,
		closed: false,
		paired: () => said.some((l) => l.startsWith("Paired")),
		request: () =>
			waitFor(() => asked.length > 0, "a pairing request at the runner", 5000),
		type: (code: string) => asked.shift()?.(code),
	};
	terminals.push(t);
	pair(controlSocket(w.paths.nova), {
		ask: () => new Promise((r) => asked.push(r)),
		say: (l) => said.push(l),
	})
		.catch((e: Error) => said.push(e.message))
		.finally(() => {
			t.closed = true;
		});
	await waitFor(
		() => said.some((l) => l.startsWith("Runner")),
		"the pairing window",
		5000,
	);
	return t;
}

/** Presses Pair; resolves to the code shown once the terminal asks for it. */
async function startPairing(cli: Terminal) {
	const card = page.locator("fox-pair");
	await card.getByLabel("Device name").fill(DEVICE);
	await card.getByRole("button", { name: "Pair", exact: true }).click();
	const shown = await card.locator(".code").textContent();
	await cli.request();
	return (shown ?? "").replace(/\s+/g, "");
}

const pairingFailed = () =>
	page.locator("fox-pair").getByText("Pairing failed").waitFor();

const devicesFile = () =>
	readFile(join(w.paths.nova.configDir, "devices.json"), "utf8");

/** `fox-runner pair` ended by itself and said why. */
const assertTimedOut = (cli: Terminal) =>
	eventually(() => {
		const said = `the terminal said: ${cli.said.join(" / ")}`;
		assert.ok(
			cli.closed,
			`fox-runner pair still waits for the code after the time-out; ${said}`,
		);
		assert.ok(
			cli.said.some((l) => /timed? ?out/i.test(l)),
			`fox-runner pair ended without saying it timed out; ${said}`,
		);
	}, 3000);

/** Types `code` into the terminal after the time-out: nothing may come of it. */
async function assertCodeIsDead(cli: Terminal, code: string, before: string) {
	// What the time-out set off may still be on its way.
	await sleep(500);
	cli.type(code);
	await sleep(1500);
	assert.ok(
		!cli.paired(),
		`the code typed after the time-out still paired the browser: ${cli.said.at(-1)}`,
	);
	assert.equal(
		await devicesFile(),
		before,
		"devices.json changed after the time-out",
	);
	await assertTimedOut(cli);
}

test("ten minutes without the code: the page says Pairing failed, fox-runner pair says it timed out and ends, and the code typed after it pairs nothing [FOX-346 AC1]", async () => {
	const before = await devicesFile();
	const cli = await terminal();
	const code = await startPairing(cli);

	await pageTimers.evaluate((t) => t.fire());
	runnerTimers?.fire();
	await pairingFailed();
	await assertCodeIsDead(cli, code, before);
});

test("the page is closed while the code shows: after ten minutes fox-runner pair says it timed out and ends, and the code typed after it pairs nothing [FOX-346 AC2]", async () => {
	const before = await devicesFile();
	const cli = await terminal();
	const code = await startPairing(cli);

	await page.close();
	// The hub notices the closed page.
	await sleep(500);
	runnerTimers?.fire();
	await assertCodeIsDead(cli, code, before);
});
