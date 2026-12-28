/**
 * FOX-175 end to end: an ordinary chat with a Grok agent from the page:
 * replies and tool calls, a turn with a background subagent, memory across
 * messages and a runner restart, pictures, a worktree of its own. World:
 * fixtures/finish-world.ts; the fake CLI's commands: fixtures/fake-grok.mjs.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import type { Locator } from "playwright";
import { agentTab } from "./fixtures/agents.ts";
import { type AdminPage, closeBrowser } from "./fixtures/browser.ts";
import {
	finishRunner,
	finishSetup,
	finishTeardown,
} from "./fixtures/finish-world.ts";
import {
	FAKE_GROK,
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
import { stopRunner, worktreeOf } from "./fixtures/reassign.ts";
import { git, waitFor } from "./fixtures/util.ts";

let admin: AdminPage | undefined;

before(() => finishSetup("fox-e2e-grok-chat-", { web: true }));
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

describe("a chat with a Grok agent (FOX-175)", () => {
	test("New chat with the Grok agent, Mode Plain: the chat shows its tool call with the output, and its reply [FOX-175 AC3]", async () => {
		const { w, d, agent, page } = await start();
		const sid = await grokNewChat(
			page,
			agent,
			"RUN echo $((40 + 2)) from tool",
		);
		await grokReply(page, "ran: 42 from tool");
		const tool = grokPane(page).locator(".items details.tool");
		assert.equal(await tool.count(), 1, "one tool call");
		await tool
			.locator("summary")
			.filter({ hasText: "echo $((40 + 2)) from tool" })
			.waitFor({ timeout: 5000 });
		await waitFor(
			async () =>
				((await tool.locator("pre").textContent()) ?? "").includes(
					"42 from tool",
				),
			"the tool call's output",
			5000,
		);
		await grokPane(page)
			.locator(".items .msg.user")
			.filter({ hasText: "RUN echo" })
			.waitFor({ timeout: 5000 });
		await grokIdle(d, "nova", sid);
		assert.equal(await grokPane(page).locator(".result.ok").count(), 1);
		const runs = await grokRuns(grokHome(w, "nova", agent));
		assert.deepEqual(
			runs.map((r) => r.cwd),
			[w.clones.nova],
			"one Grok run, in the repo",
		);
	});

	test("a background subagent: the message that says it is pending does not end the turn; the final reply shows, then the turn is over [FOX-175 AC3]", async () => {
		const { w, d, agent, page } = await start();
		const sid = await grokNewChat(page, agent, "SUBAGENT 3000");
		await grokReply(page, "pending: waiting for the subagent");
		const s = await grokSession(d, "nova", sid);
		assert.equal(s?.busy, true, "still in its turn");
		assert.equal(s?.doneAt, undefined, "no turn has ended");
		assert.equal(
			await grokPane(page).locator(".result").count(),
			0,
			"the chat shows no end of the turn",
		);
		assert.equal(await grokSays(page, "subagent says: 42").count(), 0);
		await grokReply(page, "subagent says: 42");
		await grokIdle(d, "nova", sid);
		await grokPane(page).locator(".result.ok").waitFor({ timeout: 5000 });
		assert.equal((await grokRuns(grokHome(w, "nova", agent))).length, 1);
	});

	test("the next message goes on with the same session, also after a runner restart: Grok still knows the earlier ones [FOX-175 AC4]", async () => {
		const { w, d, agent, page } = await start();
		const sid = await grokNewChat(page, agent, "my word is plum");
		await grokReply(page, "echo: my word is plum");
		await grokIdle(d, "nova", sid);
		await grokSend(page, "RECALL");
		await grokReply(page, /earlier: .*my word is plum/);
		await grokIdle(d, "nova", sid);
		await grokSend(page, "and my number is seven");
		await grokReply(page, "echo: and my number is seven");
		await grokIdle(d, "nova", sid);

		await stopRunner(w, "nova");
		await finishRunner(w, "nova", {
			claudeConfigDir: join(w.dir, "nova-claude"),
			grok: FAKE_GROK,
		});
		await waitFor(() => d.isOnline("nova"), "the device sees NOVA again");
		await page.reload();
		await agentTab(page, "Chat");
		await page
			.locator(`fox-chat button.session[data-session="${sid}"]`)
			.click({ timeout: 10_000 });
		await grokReply(page, "echo: my word is plum");
		await grokSend(page, "RECALL");
		await grokReply(page, /earlier: .*my word is plum.*my number is seven/s);
	});

	test("a picture Grok made shows as a thumbnail; a click opens the big one [FOX-175 AC5]", async () => {
		const { agent, page } = await start();
		await grokNewChat(page, agent, "IMAGE");
		await grokReply(page, "here is your picture");
		const thumb = grokPane(page).locator(".items fox-thumbs img.thumb");
		await thumb.waitFor({ timeout: 5000 });
		const width = (l: Locator) =>
			l.evaluate((i) => (i as HTMLImageElement).naturalWidth);
		await waitFor(
			async () => (await width(thumb)) === 64,
			"the thumbnail decodes",
			5000,
		);
		await thumb.click();
		const big = page.locator("dialog.lightbox[open] img");
		await big.waitFor({ timeout: 5000 });
		await waitFor(
			async () => (await width(big)) === 64,
			"the big picture decodes",
			5000,
		);
	});

	test("Mode Own worktree: Grok works on branch fox/<id> in a worktree of its own, the repo's files stay as they are [FOX-175 AC6]", async () => {
		const { w, d, agent, page } = await start();
		const sid = await grokNewChat(page, agent, "WRITE new.txt hi", "worktree");
		await grokReply(page, "wrote new.txt");
		const tree = worktreeOf(w, "nova", sid);
		assert.equal(await readFile(join(tree, "new.txt"), "utf8"), "hi\n");
		assert.equal(
			git(tree, "rev-parse", "--abbrev-ref", "HEAD"),
			`fox/${sid.slice(0, 8)}`,
		);
		assert.equal(existsSync(join(w.clones.nova, "new.txt")), false);
		assert.equal(git(w.clones.nova, "status", "--porcelain"), "");
		await grokIdle(d, "nova", sid);
		await grokSend(page, "RUN git rev-parse --abbrev-ref HEAD");
		await grokReply(page, `ran: fox/${sid.slice(0, 8)}`);
	});
});
