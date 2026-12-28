/**
 * FOX-219 end to end: the items of a Grok agent's chat show their time too.
 * World: fixtures/finish-world.ts; the fake CLI: fixtures/fake-grok.mjs.
 */
import { after, afterEach, before, describe, test } from "node:test";
import { controlSocket } from "../src/paths.ts";
import { agentPage } from "./fixtures/agents.ts";
import { type AdminPage, closeBrowser } from "./fixtures/browser.ts";
import { noonZone, openChat, showsTime } from "./fixtures/chat-time.ts";
import {
	finishSetup,
	finishTeardown,
	finishWorld,
} from "./fixtures/finish-world.ts";
import {
	grokAgent,
	grokIdle,
	grokNewChat,
	grokPane,
	grokReply,
	grokRunner,
	grokSays,
} from "./fixtures/grok.ts";

let admin: AdminPage | undefined;

before(() => finishSetup("fox-e2e-grok-time-", { web: true }));
afterEach(async () => {
	await admin?.context.close().catch(() => {});
	admin = undefined;
	await finishTeardown();
});
after(() => closeBrowser());

describe("times in a Grok agent's chat (FOX-219)", () => {
	test("my message, the tool call, Grok's reply and the turn's end show the time they happened, also after a reload [FOX-219 AC5]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { d } = await grokRunner(w, "nova");
		const agent = await grokAgent(w, d, "nova");
		const zone = noonZone();
		admin = await agentPage(w.http, controlSocket(w.paths.nova), "nova", zone);
		const { page } = admin;
		const from = Date.now();
		const id = await grokNewChat(page, agent, "RUN echo plum");
		await grokReply(page, "ran: plum");
		await grokIdle(d, "nova", id);
		// The minutes the turn ran in.
		const want: string[] = [];
		for (let t = from; t < Date.now() + 60_000; t += 60_000)
			want.push(zone.text(Math.min(t, Date.now())));
		const pane = grokPane(page);
		const all = async () => [
			await showsTime(pane.locator(".items .msg.user"), want, "my message"),
			await showsTime(
				pane.locator(".items details.tool"),
				want,
				"the tool call",
			),
			await showsTime(grokSays(page, "ran: plum"), want, "Grok's reply"),
			await showsTime(pane.locator(".items .result"), want, "the turn's end"),
		];
		const live = await all();
		await page.reload();
		await openChat(page, id);
		const reloaded = await all();
		if (live.join() !== reloaded.join())
			throw new Error(`a reload changed the times: ${live} → ${reloaded}`);
	});
});
