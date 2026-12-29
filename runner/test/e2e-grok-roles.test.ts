/**
 * FOX-175 end to end: a Grok agent as planner and as manager: they use the
 * runner's commands and change no file. World: fixtures/finish-world.ts; the
 * fake CLI's commands: fixtures/fake-grok.mjs.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import type { Page } from "playwright";
import type { DeviceClient } from "../src/devtools/device.ts";
import { type AdminPage, closeBrowser } from "./fixtures/browser.ts";
import { listedOn } from "./fixtures/cancel-cleanup.ts";
import {
	type FinishWorld,
	finishSetup,
	finishTeardown,
} from "./fixtures/finish-world.ts";
import {
	grokHome,
	grokIdle,
	grokNewChat,
	grokPane,
	grokReply,
	grokRuns,
	grokSays,
	grokSend,
	grokSession,
	grokStart,
} from "./fixtures/grok.ts";
import { git, waitFor } from "./fixtures/util.ts";

let admin: AdminPage | undefined;

before(() => finishSetup("fox-e2e-grok-roles-", { web: true }));
afterEach(async () => {
	await admin?.context.close().catch(() => {});
	admin = undefined;
	await finishTeardown();
});
after(() => closeBrowser());

async function start() {
	const s = await grokStart();
	admin = s.admin;
	return { ...s, page: admin.page };
}

/** The open chat's Grok can neither make nor change a file, in the repo or in its own dir. */
async function changesNoFile(
	w: FinishWorld,
	d: DeviceClient,
	page: Page,
	sid: string,
	agent: string,
) {
	const repo = w.clones.nova;
	const before = await readFile(join(repo, "a.txt"), "utf8");
	const tries: [string, string][] = [
		[`WRITE ${join(repo, "made.txt")} x`, "write failed"],
		[`EDIT ${join(repo, "a.txt")} a b`, "edit failed"],
		["WRITE own.txt x", "write failed"],
	];
	const answers = grokSays(page, /failed|wrote|edited/);
	for (const [i, [say, reply]] of tries.entries()) {
		await grokIdle(d, "nova", sid);
		await grokSend(page, say);
		await waitFor(
			async () => (await answers.count()) === i + 1,
			`an answer to ${say}`,
			8000,
		);
		assert.match(
			(await answers.last().textContent()) ?? "",
			new RegExp(reply),
			say,
		);
	}
	assert.equal(existsSync(join(repo, "made.txt")), false);
	assert.equal(await readFile(join(repo, "a.txt"), "utf8"), before);
	assert.equal(git(repo, "status", "--porcelain"), "");
	const cwd = (await grokRuns(grokHome(w, "nova", agent))).at(-1)?.cwd;
	assert.ok(cwd, "Grok ran");
	assert.equal(existsSync(join(cwd, "own.txt")), false);
}

describe("a Grok agent as planner and manager (FOX-175)", () => {
	test("Mode Planner: Grok creates a ticket draft with the runner's command and cannot change any file [FOX-175 AC7]", async () => {
		const { w, d, agent, page } = await start();
		const sid = await grokNewChat(
			page,
			agent,
			'RUN "$FOX_RUNNER_BIN" ticket draft create --repo fox --weight light --title "Grok draft" --story "As the owner I want it." --criterion "it works"',
			"planner",
		);
		await grokReply(page, /ran: /);
		const draft = w.tickets.list().find((t) => t.title === "Grok draft");
		assert.equal(
			draft?.status,
			"draft",
			`the draft is stored; the chat shows: ${await grokPane(page).textContent()}`,
		);
		assert.equal((await grokSession(d, "nova", sid))?.planner, true);
		await changesNoFile(w, d, page, sid, agent);
	});

	test("Mode Manager: Grok starts a worker with the runner's command, the worker does its turn, and Grok itself cannot change any file [FOX-175 AC8]", async () => {
		const { w, d, agent, page } = await start();
		const sid = await grokNewChat(
			page,
			agent,
			'RUN "$FOX_RUNNER_BIN" worker create "hello worker"',
			"manager",
		);
		await grokReply(page, /ran: /);
		const worker = (await listedOn(d, "nova")).find((s) => s.parent === sid);
		assert.ok(
			worker,
			`a worker under the manager; the chat shows: ${await grokPane(page).textContent()}`,
		);
		assert.ok(worker.worktree, "in a worktree of its own");
		assert.equal((await grokSession(d, "nova", sid))?.manager, true);
		await grokIdle(d, "nova", worker.sessionId);
		await changesNoFile(w, d, page, sid, agent);
	});
});
