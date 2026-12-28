/**
 * FOX-65 in the 工單 detail (headless Chromium): 「改派到 Rho」 on a ready
 * ticket whose runner is offline, and the button off with its reason when
 * a reassign is not allowed. Each test its own hub with a NOVA and a Rho
 * runner (`fixtures/finish-world.ts`); the page pairs with NOVA, and with
 * the Rho from the Runner tab, so the Rho trusts the page's signature.
 */

import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import type { Page } from "playwright";
import { controlSocket } from "../src/paths.ts";
import { ownerHeaders } from "./fixtures/access.ts";
import {
	closeBrowser,
	openAdmin,
	pairInPage,
	runnerDetails,
} from "./fixtures/browser.ts";
import {
	finishDevice as deviceOf,
	finishSetup,
	finishTeardown,
	finishWorld as freshWorld,
	finishTicket as must,
	finishReady as readyTicket,
	finishRunner as upRunner,
	type FinishWorld as World,
} from "./fixtures/finish-world.ts";
import {
	autoStart,
	ranOnReady,
	reassignEvent,
	runningOn,
	stopRunner,
} from "./fixtures/reassign.ts";
import {
	button,
	detailSub,
	openTicket,
	ticketDetail,
} from "./fixtures/tickets-ui.ts";
import { waitFor } from "./fixtures/util.ts";

/** A page on the world's hub paired with NOVA, and with the Rho when it is up. */
async function pairedWith(w: World): Promise<Page> {
	const a = await openAdmin(w.http, ownerHeaders);
	await pairInPage(a.page, controlSocket(w.paths.nova), "Playwright");
	await a.page.locator("nav.tabs").waitFor({ state: "visible" });
	if (w.live.rho) {
		await a.page
			.locator("nav.tabs")
			.getByRole("button", { name: "Runners", exact: true })
			.click();
		const rhoRow = a.page.locator(
			'fox-runners article.runner-card[data-runner="rho"]',
		);
		// In the Details dialog (FOX-165); Pair closes it.
		await button(await runnerDetails(rhoRow), "Pair with this browser").click();
		await pairInPage(a.page, controlSocket(w.paths.rho), "Playwright Rho");
	}
	return a.page;
}

const reassignButton = (page: Page) =>
	button(ticketDetail(page), "Reassign to Rho");
const reassignOff = (page: Page) =>
	ticketDetail(page).locator("span.reassign-off");

/** The detail of ticket `id` shows 改派到 Rho turned off with a reason matching `why`. */
async function offWith(page: Page, id: number, why: RegExp) {
	await openTicket(page, id);
	await reassignButton(page).waitFor({ timeout: 10_000 });
	assert.equal(await reassignButton(page).isDisabled(), true, "turned off");
	await waitFor(
		async () => why.test((await reassignOff(page).textContent()) ?? ""),
		`the reason says ${why}`,
	);
}

/** No usable 改派 button in ticket `id`'s detail (none, or turned off). */
async function noReassign(page: Page, id: number) {
	await openTicket(page, id);
	const b = reassignButton(page);
	if ((await b.count()) > 0)
		assert.equal(await b.isDisabled(), true, `no reassign for ${id}`);
}

before(() => finishSetup("fox-e2e-reassign-ui-", { web: true }));
afterEach(finishTeardown);
after(closeBrowser);

describe("改派 in the ticket detail (FOX-65)", () => {
	test("a ready ticket that ran on NOVA, NOVA offline: the owner presses 改派到 Rho, the hub moves it, the Rho starts it and the detail says 執行於 Rho [FOX-65 AC1]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		await upRunner(w, "rho");
		const d = await deviceOf(w);
		const page = await pairedWith(w);
		await stopRunner(w, "nova");
		const { id } = await ranOnReady(w, d.key, "nova", "從頁面改派");
		await openTicket(page, id);
		assert.match((await detailSub(page).textContent()) ?? "", /ran on NOVA/);
		await reassignButton(page).click({ timeout: 10_000 });
		await runningOn(w, id, "rho");
		assert.equal(
			reassignEvent(w, id),
			"Reassigned: NOVA → Rho (taking over from base)",
		);
		await openTicket(page, id);
		await waitFor(
			async () =>
				/ran on Rho/.test((await detailSub(page).textContent()) ?? ""),
			"the detail says 執行於 Rho",
		);
	});

	test("改派 is off with its reason for a target that is offline, and absent or off for a ticket not ready or never run [FOX-65 AC4]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		const d = await deviceOf(w);
		await autoStart(w, d, "nova", false);
		const page = await pairedWith(w);
		const fresh = await readyTicket(w, "沒跑過");
		const running = await readyTicket(w, "跑著的");
		w.tickets.start(running, "nova-run", "nova");
		const { id } = await ranOnReady(w, d.key, "nova", "Rho 不在");
		await stopRunner(w, "nova");
		// Both runners offline: the target is the reason.
		await offWith(page, id, /offline/);
		await noReassign(page, fresh);
		await noReassign(page, running);
		assert.equal(must(w, id).ranOn, "nova");
	});

	test("the Rho cannot run the repo (its claude is missing): 改派到 Rho is off and says why [FOX-65 AC4]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		await upRunner(w, "rho", { claude: { bin: "/nonexistent/claude" } });
		await waitFor(
			() => w.relay.runnerState("rho").env?.claude,
			"the Rho reports its env problem",
		);
		const d = await deviceOf(w);
		const page = await pairedWith(w);
		await stopRunner(w, "nova");
		const { id } = await ranOnReady(w, d.key, "nova", "Rho 跑不了");
		await offWith(page, id, /cannot run|claude/);
	});

	test("NOVA online (paused) holding the ticket: 改派到 Rho is off and says NOVA is online [FOX-65 AC6]", async () => {
		const w = await freshWorld();
		await upRunner(w, "nova");
		await upRunner(w, "rho");
		const d = await deviceOf(w);
		await autoStart(w, d, "nova", false);
		const page = await pairedWith(w);
		const { id } = await ranOnReady(w, d.key, "nova", "NOVA online");
		await offWith(page, id, /is online/);
		assert.equal(must(w, id).ranOn, "nova");
	});
});
