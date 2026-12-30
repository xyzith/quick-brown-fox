/**
 * FOX-316 end to end: a runner that cannot sandbox, for want of bubblewrap or
 * because it fails, says so on the page and starts neither a ticket nor a
 * weekly check (AC6). World and helpers: fixtures/sandbox.ts,
 * sandbox-weekly.ts.
 */
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { after, afterEach, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { controlSocket } from "../src/paths.ts";
import { ownerHeaders } from "./fixtures/access.ts";
import { closeBrowser, openAdmin, pairInPage } from "./fixtures/browser.ts";
import {
	finishReady,
	finishSetup,
	finishTicket,
} from "./fixtures/finish-world.ts";
import { runningOn } from "./fixtures/reassign.ts";
import {
	type SandboxWorld,
	sandboxDevice,
	sandboxRunner,
	sandboxRunnerKilled,
	sandboxTeardown,
	sandboxWorld,
	scriptFile,
	shOutside,
	shResult,
	shText,
} from "./fixtures/sandbox.ts";
import {
	hubClock,
	pairedKey,
	weeklyDue,
	weeklyRun,
} from "./fixtures/sandbox-weekly.ts";
import { jsonLines } from "./fixtures/turns.ts";

before(() => finishSetup("sbx-", { web: true }));
afterEach(sandboxTeardown);
after(closeBrowser);

/** What the page's reason must name. */
const REASON = /bubblewrap|bwrap/i;
const NODE = dirname(process.execPath);

/** A PATH with every tool of this machine but bwrap. */
async function pathWithout(w: SandboxWorld) {
	const dir = join(w.dir, "bin");
	await mkdir(dir);
	for (const f of await readdir("/usr/bin"))
		if (f !== "bwrap") await symlink(join("/usr/bin", f), join(dir, f));
	return `${NODE}:${dir}`;
}

/** A PATH whose bwrap fails as it does where user namespaces are off. */
async function pathBroken(w: SandboxWorld) {
	const dir = join(w.dir, "bin");
	await scriptFile(
		join(dir, "bwrap"),
		"#!/bin/sh\necho 'bwrap: setting up uid map: Permission denied' >&2\nexit 1\n",
	);
	return `${dir}:${NODE}:/usr/bin:/bin`;
}

/** The claude processes started as a session, by their session id. */
async function sessionStarts(log: string) {
	const starts = jsonLines(await readFile(log, "utf8")) as { argv: string[] }[];
	return starts.flatMap(({ argv }) => {
		const i = argv.findIndex((a) => a === "--session-id" || a === "--resume");
		return i < 0 ? [] : [argv[i + 1]];
	});
}

for (const { what, path, probe } of [
	{ what: "no bubblewrap installed", path: pathWithout, probe: 127 },
	{
		what: "a bubblewrap that cannot create a sandbox",
		path: pathBroken,
		probe: 1,
	},
])
	test(`a runner with ${what} says why on the page, and starts no ticket and no weekly check, sandboxed or not [FOX-316 AC6]`, async () => {
		const { clock, hub } = hubClock();
		const w = await sandboxWorld({ hub });
		const key = await pairedKey(w);
		const PATH = await path(w);
		const bwrap = "bwrap --ro-bind / / true";
		const without = await shOutside(w, `PATH='${PATH}'; ${bwrap}`);
		assert.equal(without.code, probe, without.out);
		assert.equal((await shOutside(w, bwrap)).code, 0, "bwrap works here");

		const log = join(w.dir, "claude-starts.jsonl");
		const id = await finishReady(w, "Wait for a runner", {
			prompt: shText("echo started"),
		});
		await sandboxRunner(w, { path: PATH, fakeArgs: ["--fake-log", log] });
		await weeklyDue(w, key, clock);
		const d = await sandboxDevice(w);
		const chat = await d.command("session.create", {
			cwd: w.home,
			prompt: shText("echo chatting"),
		});
		assert.ok(chat.ok, String(chat.error));
		const { sessionId } = chat.result as { sessionId: string };
		assert.match(
			(await shResult(w, sessionId, "echo chatting")).out,
			/chatting/,
		);
		await sleep(5000);

		assert.deepEqual(
			await sessionStarts(log),
			[sessionId],
			"the owner's chat is the only claude session that ran",
		);
		assert.equal(finishTicket(w, id).status, "ready");
		assert.deepEqual(finishTicket(w, id).sessions, []);
		assert.equal((await weeklyRun(w))?.session, undefined);

		const { page } = await openAdmin(w.http, ownerHeaders);
		await pairInPage(page, controlSocket(w.paths.nova), "Playwright", "nova");
		await page.locator("nav.tabs").waitFor({ state: "visible" });
		const reason = page.locator("main").getByText(REASON).first();
		const shown = async (tab: string) => {
			await page
				.locator("nav.tabs")
				.getByRole("link", { name: tab, exact: true })
				.click();
			return reason.waitFor({ timeout: 5000 }).then(
				() => true,
				() => false,
			);
		};
		assert.ok(
			(await shown("Tickets")) || (await shown("Runners")),
			"the page says why",
		);

		await sandboxRunnerKilled(w);
		await sandboxRunner(w);
		await runningOn(w, id, "nova");
	});
