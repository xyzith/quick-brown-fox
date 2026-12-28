/**
 * FOX-230 end to end: the header shows the use of one agent, the first in the
 * owner's agent order that is online and has any, whatever its kind; on a
 * phone one percentage. World: fixtures/finish-world.ts, NOVA with a claude
 * agent at 30% / 10% and Rho with a claude that reports none and a Grok at 5%.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import type { Page } from "playwright";
import {
	gateAccount,
	gateOrderOpen,
	gateOrderShown,
	gateRunner,
} from "./fixtures/agent-gates.ts";
import { agentShows } from "./fixtures/agents.ts";
import { bookingUse } from "./fixtures/booking.ts";
import { type AdminPage, closeBrowser, dragGrip } from "./fixtures/browser.ts";
import {
	finishSetup,
	finishTeardown,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { grokPage } from "./fixtures/grok.ts";
import { setAgentOrder, usageRunner } from "./fixtures/grok-usage.ts";
import { stopRunner } from "./fixtures/reassign.ts";
import { waitFor } from "./fixtures/util.ts";

let admin: AdminPage | undefined;

before(() => finishSetup("fox-e2e-header-usage-", { web: true }));
afterEach(async () => {
	await admin?.context.close().catch(() => {});
	admin = undefined;
	await finishTeardown();
});
after(() => closeBrowser());

/** The world above and a page paired with NOVA; `order` gets the Grok agent's id. */
async function start(order: (grok: string) => string[]) {
	const w = await finishWorld({ order: ["nova", "rho"] });
	await gateRunner(w, "nova", [gateAccount("1")]);
	const { d, agent } = await usageRunner(w, "rho", 5);
	await bookingUse(d, "nova", "claude", 0.3);
	await setAgentOrder(w, order(agent));
	admin = await grokPage(w, "nova");
	return { w, agent, page: admin.page };
}

const header = (page: Page) => page.locator("fox-runner-status");

/** The header's one use is claude's, or the Grok agent's, and names it. */
async function headerShows(page: Page, whose: "claude" | "grok") {
	const h = header(page);
	const claude = whose === "claude";
	await agentShows(
		h,
		claude ? /5h 30%.*7d 10%/ : /7d 5%/,
		`the header shows ${whose}'s use`,
		8000,
	);
	const text = (await h.textContent()) ?? "";
	assert.match(text, claude ? /claude/i : /grok/i, `names it: ${text}`);
	assert.doesNotMatch(
		text,
		claude ? /grok|7d 5%/i : /claude|5h|10%/i,
		`and no other agent's use: ${text}`,
	);
	assert.equal(await h.locator(".quota-pct").count(), claude ? 2 : 1);
	assert.match(text, /NOVA online/);
}

describe("the header's usage follows the agent order (FOX-230)", () => {
	test("the first agent with a use is claude's; the owner drags Grok to the top and the header shows Grok's 7d instead; Rho offline, claude's again [FOX-230 AC7]", async () => {
		// Rho's claude is before them all but has no use to show.
		const { w, agent, page } = await start((grok) => [
			"rho/claude",
			"nova/claude",
			`rho/${grok}`,
		]);
		await headerShows(page, "claude");
		await agentShows(header(page), /Rho online/, "Rho's state");
		await gateOrderOpen(page);
		const row = (runner: string, id: string) =>
			page.locator(
				`ol.agent-order > li[data-runner="${runner}"][data-agent="${id}"]`,
			);
		await dragGrip(page, row("rho", agent), row("rho", "claude"));
		await waitFor(
			async () => (await gateOrderShown(page))[0] === `rho/${agent}`,
			"Grok is first in the order",
			5000,
		);
		await headerShows(page, "grok");
		await agentShows(header(page), /Rho online/, "Rho's state");
		await stopRunner(w, "rho");
		await agentShows(header(page), /Rho offline/, "Rho's state", 8000);
		await headerShows(page, "claude");
	});

	test("at 390px with Grok first, the folded status line shows its 7-day percentage and no other [FOX-230 AC8]", async () => {
		const { page } = await start((grok) => [
			`rho/${grok}`,
			"nova/claude",
			"rho/claude",
		]);
		await page.setViewportSize({ width: 390, height: 800 });
		const toggle = header(page).locator('button[aria-expanded="false"]');
		await toggle.waitFor({ timeout: 5000 });
		const shown = async () =>
			(await toggle.locator(".quota-pct").allInnerTexts()).join(" ");
		await waitFor(
			async () => (await shown()) === "5%",
			"the folded status line shows 5%",
			8000,
		).catch(async (e: Error) =>
			assert.fail(`${e.message}; it shows "${await shown()}"`),
		);
		assert.ok(
			await toggle.locator(".quota-pct").isVisible(),
			"the percentage is visible",
		);
	});
});
