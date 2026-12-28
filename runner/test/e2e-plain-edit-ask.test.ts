/**
 * FOX-254: a plain session asks before its first edit. Each test its own
 * hub, runner, repo clone and paired page (`fixtures/edit-ask.ts`); the fake
 * claude edits real files and asks first only when what the runner gave it
 * says so, like the real CLI.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import type { DeviceClient } from "../src/devtools/device.ts";
import { LANGUAGE_RULE } from "../src/manager.ts";
import { closeBrowser } from "./fixtures/browser.ts";
import { processAlive } from "./fixtures/cancel-cleanup.ts";
import {
	answerCard,
	EDIT_APP,
	EDIT_TOOLS,
	type EditWorld,
	editAsks,
	editCall,
	editCards,
	editInit,
	editOnDisk,
	editSession,
	editSessionInfo,
	editsAtOnce,
	editTurnsEnded,
	editWorld,
	sayTo,
	showEditChat,
} from "./fixtures/edit-ask.ts";
import {
	repoReady,
	repoRunner,
	repoSetup,
	repoTeardown,
} from "./fixtures/repo-world.ts";
import { runnerCli, waitFor } from "./fixtures/util.ts";

const STEP = 10_000;

before(async () => {
	await repoSetup("fox-e2e-plain-edit-ask-", { web: true });
});
afterEach(repoTeardown);
after(async () => {
	await closeBrowser();
});

/** A plain session in the clone with its chat open. */
async function plainChat(e: EditWorld) {
	const sid = await editSession(e.d, { cwd: e.clone, prompt: "a small talk" });
	await showEditChat(e.page, e.d, sid);
	return sid;
}

/** A plain session whose first edit the owner allowed. */
async function allowedChat(e: EditWorld) {
	const sid = await plainChat(e);
	const first = editCall(e.clone, "Edit");
	await editAsks(e, sid, first);
	await answerCard(e, sid, "Allow");
	assert.equal(editOnDisk(first), first.after, "the allowed edit is done");
	return sid;
}

const grantTickets = (d: DeviceClient, sessionId: string) =>
	d.command("session.allowTickets", { sessionId }, 30_000, "nova");

/** The session's appended system prompt less the language rule every session has (it names AskUserQuestion too). */
const systemRules = async (d: DeviceClient, sid: string) => {
	const { argv } = await editInit(d, sid);
	const text = argv[argv.indexOf("--append-system-prompt") + 1] ?? "";
	assert.ok(text.includes(LANGUAGE_RULE), "it has a system prompt");
	return text.replace(LANGUAGE_RULE, "");
};

describe("a plain session asks before its first edit (FOX-254)", () => {
	for (const tool of EDIT_TOOLS)
		test(`a plain session's first ${tool}: an Allow / Deny card on its chat page, the file unchanged until it is answered [FOX-254 AC1]`, async () => {
			const e = await editWorld();
			const sid = await plainChat(e);
			await editAsks(e, sid, editCall(e.clone, tool));
		});

	test("Allow tickets does not allow edits: the first edit after it still asks [FOX-254 AC1]", async () => {
		const e = await editWorld();
		const sid = await plainChat(e);
		const ack = await grantTickets(e.d, sid);
		assert.equal(ack.ok, true, ack.error ?? "");
		await editTurnsEnded(e.d, sid, 2);
		await editAsks(e, sid, editCall(e.clone, "Edit"));
	});

	test("Allow: that edit is done, and later Edit, Write and NotebookEdit calls in the session are done without a card, after Allow tickets too [FOX-254 AC2]", async () => {
		const e = await editWorld();
		const sid = await allowedChat(e);
		await editsAtOnce(e, sid, editCall(e.clone, "Write"));
		await editsAtOnce(e, sid, editCall(e.clone, "NotebookEdit"));
		const ack = await grantTickets(e.d, sid);
		assert.equal(ack.ok, true, ack.error ?? "");
		await editTurnsEnded(e.d, sid, 5);
		await editsAtOnce(e, sid, editCall(e.clone, "Write", "later.txt"));
	});

	test("Deny: the file is unchanged, the session goes on talking, and its next edit asks again [FOX-254 AC3]", async () => {
		const e = await editWorld();
		const sid = await plainChat(e);
		const edit = editCall(e.clone, "Edit");
		const before = editOnDisk(edit);
		await editAsks(e, sid, edit);
		await answerCard(e, sid, "Deny");
		assert.equal(editOnDisk(edit), before, "unchanged after Deny");
		await sayTo(e.d, sid, "what else is there");
		await e.page
			.locator("fox-chat .items .msg.assistant")
			.filter({ hasText: "echo: what else is there" })
			.waitFor({ timeout: STEP });
		await editTurnsEnded(e.d, sid, 3);
		await editAsks(e, sid, edit);
		await answerCard(e, sid, "Allow");
		assert.equal(editOnDisk(edit), edit.after, "done once allowed");
	});

	test("an allowed session whose claude ended is resumed: its edits need no card [FOX-254 AC4]", async () => {
		const e = await editWorld();
		const sid = await allowedChat(e);
		const { pid } = await editInit(e.d, sid);
		process.kill(pid, "SIGTERM");
		await waitFor(
			async () => (await editSessionInfo(e.d, sid))?.running === false,
			"claude ended",
			STEP,
		);
		await editsAtOnce(e, sid, editCall(e.clone, "Write"));
		assert.notEqual((await editInit(e.d, sid)).pid, pid, "a resumed claude");
		await editsAtOnce(e, sid, editCall(e.clone, "NotebookEdit"));
	});

	test("an allowed session goes on after a runner restart: its edits need no card [FOX-254 AC4]", async () => {
		const e = await editWorld();
		const sid = await allowedChat(e);
		await e.w.runner?.stop();
		await waitFor(() => !e.d.isOnline("nova"), "device sees the runner go");
		await repoRunner(e.w);
		await waitFor(() => e.d.isOnline("nova"), "device sees the runner back");
		await showEditChat(e.page, e.d, sid);
		await editsAtOnce(e, sid, editCall(e.clone, "Write"));
		await editsAtOnce(e, sid, editCall(e.clone, "NotebookEdit"));
	});

	test("the runner is killed while an allowed session's turn runs; claude lives on and ends its turn, and with a new runner the session's edits need no card [FOX-254 AC4]", async () => {
		const e = await editWorld({ ownProcess: true });
		const sid = await allowedChat(e);
		const { pid } = await editInit(e.d, sid);
		await sayTo(e.d, sid, "SLEEP 3000");
		await waitFor(
			async () => (await editSessionInfo(e.d, sid))?.busy === true,
			"the turn runs",
			STEP,
		);
		e.kill?.();
		await waitFor(() => !e.d.isOnline("nova"), "device sees the runner go");
		assert.ok(processAlive(pid), "claude lives on");
		await repoRunner(e.w);
		await waitFor(() => e.d.isOnline("nova"), "device sees the runner back");
		await waitFor(
			() => !processAlive(pid),
			"claude ended its turn alone",
			STEP,
		);
		await editTurnsEnded(e.d, sid, 3);
		await showEditChat(e.page, e.d, sid);
		await editsAtOnce(e, sid, editCall(e.clone, "Write"));
		await editsAtOnce(e, sid, editCall(e.clone, "NotebookEdit"));
	});

	test("a new plain session's system prompt has the rules on asking before a change; an own worktree session's has not [FOX-254 AC5]", async () => {
		const e = await editWorld();
		const plain = await systemRules(
			e.d,
			await editSession(e.d, { cwd: e.clone, prompt: "talk" }),
		);
		for (const [what, re] of [
			["it may be a discussion only", /discuss/i],
			[
				"say in a few lines what will change first",
				/(describe|explain|say|tell|outline)[^.]*(few|short|brief)[^.]*(lines|sentences)?/i,
			],
			["the edit tools", /\bedit/i],
			["ask with AskUserQuestion", /AskUserQuestion/],
			["for changes through Bash", /\bBash\b/],
			["and commits", /\bcommit/i],
			["nothing more to ask once allowed", /\b(allow|approv|permi)/i],
			["reading needs no asking", /\bread(ing|-only)?\b/i],
		] as const)
			assert.match(plain, re, what);
		const worktree = await systemRules(
			e.d,
			await editSession(e.d, { cwd: e.clone, prompt: "work", worktree: {} }),
		);
		assert.doesNotMatch(worktree, /AskUserQuestion/);
		assert.doesNotMatch(worktree, /discuss/i);
	});

	test("an own worktree session, a worker and a ticket session edit at once, with no card [FOX-254 AC6]", async () => {
		const e = await editWorld();
		const { d, w } = e;
		const manager = await editSession(d, {
			cwd: e.clone,
			prompt: "lead",
			manager: true,
		});
		const worker = await runnerCli((await editInit(d, manager)).foxEnv, [
			"worker",
			"create",
			"a worker",
		]);
		assert.equal(worker.code, 0, worker.stderr);
		const ticket = await repoReady(w, "Edit ticket", EDIT_APP.name);
		const kinds = {
			"own worktree": await editSession(d, {
				cwd: e.clone,
				prompt: "work",
				worktree: {},
			}),
			worker: (JSON.parse(worker.stdout) as { sessionId: string }).sessionId,
			ticket: (await waitFor(() => {
				const t = w.tickets.get(ticket);
				return t?.status === "running" && t.sessions.at(-1);
			}, "the ticket session starts")) as string,
		};
		for (const [kind, sid] of Object.entries(kinds)) {
			await editTurnsEnded(d, sid, 1);
			const { cwd } = await editInit(d, sid);
			assert.notEqual(cwd, e.clone, `${kind}: in its own worktree`);
			await showEditChat(e.page, d, sid);
			for (const tool of EDIT_TOOLS)
				await editsAtOnce(e, sid, editCall(cwd, tool));
			assert.equal(await editCards(e.page).count(), 0, `${kind}: no card`);
		}
	});
});
