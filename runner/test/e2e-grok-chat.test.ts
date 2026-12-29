/**
 * FOX-175 end to end: an ordinary chat with a Grok agent from the page:
 * memory across messages and a runner restart, a worktree of its own. World:
 * fixtures/finish-world.ts; the fake CLI's commands: fixtures/fake-grok.mjs.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { agentTab } from "./fixtures/agents.ts";
import { type AdminPage, closeBrowser } from "./fixtures/browser.ts";
import {
	finishRunner,
	finishSetup,
	finishTeardown,
} from "./fixtures/finish-world.ts";
import {
	FAKE_GROK,
	grokIdle,
	grokNewChat,
	grokReply,
	grokSend,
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
