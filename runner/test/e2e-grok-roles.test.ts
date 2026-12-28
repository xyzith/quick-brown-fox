/**
 * FOX-175 end to end: a Grok agent as planner and as manager: they use the
 * runner's commands and change no file; a question with options as a card;
 * a planner's tokens on the Usage tab. World: fixtures/finish-world.ts; the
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
import {
	eventually,
	loadUsage,
	readUsage,
	usageCells,
	usageRow,
} from "./fixtures/usage.ts";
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

	test("a question with options in a Planner chat is a card as claude's; the clicked answer reaches Grok, which goes on in the same turn [FOX-175 AC9]", async () => {
		const { w, d, agent, page } = await start();
		const sid = await grokNewChat(page, agent, "ASK", "planner");
		const card = grokPane(page).locator(".items fox-ask-card");
		await card.locator("form").waitFor({ timeout: 8000 });
		await card.getByText("Which color?").waitFor({ timeout: 2000 });
		await card.getByText("Like the sea").waitFor({ timeout: 2000 });
		assert.equal(await card.locator('input[value="Red"]').count(), 1);
		const asked = await grokSession(d, "nova", sid);
		assert.equal(asked?.waiting, true, "the list says it waits for an answer");
		assert.equal(asked?.doneAt, undefined, "its turn goes on");
		await card.locator('input[value="Blue"]').check();
		await card.getByRole("button", { name: "Send", exact: true }).click();
		await grokReply(page, /told: .*Blue/s);
		await card.getByText(/Answered/).waitFor({ timeout: 5000 });
		assert.equal(await card.locator("form").count(), 0, "no form left");
		await grokIdle(d, "nova", sid);
		assert.equal(
			(await grokRuns(grokHome(w, "nova", agent))).length,
			1,
			"one Grok run: the same turn",
		);
	});

	test("a planner chat of three turns: the Usage tab's planners show the sum of the turns' tokens [FOX-175 AC12]", async () => {
		const { d, agent, page } = await start();
		const sid = await grokNewChat(
			page,
			agent,
			"USAGE 100 7 1000 10",
			"planner",
		);
		const says = async (n: number) => {
			await waitFor(
				async () =>
					(await grokPane(page).locator(".items .result.ok").count()) === n,
				`${n} turns done`,
				8000,
			);
			await grokIdle(d, "nova", sid);
		};
		await says(1);
		await grokSend(page, "USAGE 200 0 3000 20");
		await says(2);
		await grokSend(page, "USAGE 50 0 500 5");
		await says(3);
		await loadUsage(page);
		await eventually(async () => {
			const t = await readUsage(page);
			const { input, cacheWrite, cacheRead, output } = usageCells(
				t,
				usageRow(t, "Planners (all)"),
			);
			assert.deepEqual(
				{ input, cacheWrite, cacheRead, output },
				{ input: 350, cacheWrite: 7, cacheRead: 4500, output: 35 },
			);
		}, 8000);
	});
});
