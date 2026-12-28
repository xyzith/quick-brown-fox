/**
 * FOX-264 in headless Chromium: a running ticket's row in the ticket list
 * says which runner it is on (「on NOVA」), in grey right after the status
 * tag. Each test its own hub with a NOVA and a Rho runner
 * (`fixtures/test-yield.ts`), the page paired with NOVA. Running tickets are
 * seeded in the hub.db, except where NOVA really starts one (AC4).
 */

import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import type { RunnerId, Ticket } from "@fox/shared";
import type { Page } from "playwright";
import { controlSocket } from "../src/paths.ts";
import { ownerHeaders } from "./fixtures/access.ts";
import { closeBrowser, openAdmin, pairInPage } from "./fixtures/browser.ts";
import { colorOf } from "./fixtures/tag.ts";
import {
	type YieldWorld,
	yieldReady,
	yieldRunner,
	yieldSetup,
	yieldTeardown,
	yieldWorld,
} from "./fixtures/test-yield.ts";
import { reloadTickets, STATUS_TAG, ticketRow } from "./fixtures/tickets-ui.ts";
import { tamperTicket, waitFor } from "./fixtures/util.ts";

before(() => yieldSetup({ web: true }));
afterEach(yieldTeardown);
after(closeBrowser);

/** A world with NOVA online (taking no tickets yet) and the page paired with it. */
async function world() {
	const w = await yieldWorld(500);
	await yieldRunner(w, "nova");
	const { page } = await openAdmin(w.http, ownerHeaders);
	await pairInPage(page, controlSocket(w.paths.nova), "Row runner page");
	return { w, page };
}

/** A ticket that was started on `on`, now in `status`; `more` changes it further. */
function startedOn(
	w: YieldWorld,
	on: RunnerId,
	status: Ticket["status"],
	more: (t: Ticket) => void = () => {},
) {
	const { id } = w.tickets.create(
		{
			title: `Started, now ${status}`,
			repo: "fox",
			story: "s",
			acceptance: ["works"],
		},
		"user",
	);
	tamperTicket(`${w.dir}/hub.db`, id, (t) => {
		t.status = status;
		t.ranOn = on;
		more(t);
	});
	return id;
}

/** The row's second line: its status tag, the text node right after that tag, and that text's colour (its parent's). */
async function lineOf(page: Page, id: number) {
	const tag = ticketRow(page, id).locator(`span.sub ${STATUS_TAG}`);
	return tag.evaluate((e) => ({
		status: (e.textContent ?? "").trim(),
		rest: (e.nextSibling?.nodeValue ?? "").trim(),
		color: getComputedStyle(e.parentElement as HTMLElement).color,
	}));
}

/** The row has the status tag `status` and then, in grey, 「on `name`」. */
async function showsRunner(
	page: Page,
	id: number,
	status: string,
	name: string,
) {
	const line = await lineOf(page, id);
	assert.equal(line.status, status);
	assert.match(line.rest, new RegExp(`^on ${name}(?= ·|$)`));
	assert.equal(line.color, await colorOf(page, "--muted"), "in grey");
}

/** The row has the status tag `status` and names no runner anywhere. */
async function showsNoRunner(page: Page, id: number, status: string) {
	assert.equal((await lineOf(page, id)).status, status);
	assert.doesNotMatch(
		(await ticketRow(page, id).textContent()) ?? "",
		/NOVA|\bRho\b/,
	);
}

describe("the runner in a running ticket's row (FOX-264)", () => {
	test("a ticket running on NOVA and one on Rho say on NOVA and on Rho after the status tag [FOX-264 AC1]", async () => {
		const { w, page } = await world();
		const nova = startedOn(w, "nova", "running");
		const rho = startedOn(w, "rho", "running");
		await reloadTickets(page);
		await ticketRow(page, rho).waitFor();
		await showsRunner(page, nova, "Running", "NOVA");
		await showsRunner(page, rho, "Running", "Rho");
	});

	test("a Pending ticket on NOVA says on NOVA and still why it waits [FOX-264 AC2]", async () => {
		const { w, page } = await world();
		const id = startedOn(w, "nova", "running", (t) => {
			t.waitingTest = {
				job: "job-1",
				kind: "e2e",
				runners: ["rho"],
				since: new Date().toISOString(),
			};
		});
		await reloadTickets(page);
		await ticketRow(page, id).waitFor();
		assert.match(
			(await lineOf(page, id)).rest,
			/Waiting for e2e tests \(Rho offline\)/,
		);
		await showsRunner(page, id, "Pending", "NOVA");
	});

	test("a never started Approved ticket and one in Review that ran on NOVA name no runner, a running one does [FOX-264 AC3]", async () => {
		const { w, page } = await world();
		const approved = await yieldReady(w, "Never started");
		const review = startedOn(w, "nova", "review");
		const running = startedOn(w, "nova", "running");
		await reloadTickets(page);
		await ticketRow(page, running).waitFor();
		await showsNoRunner(page, approved, "Approved");
		await showsNoRunner(page, review, "In review");
		await showsRunner(page, running, "Running", "NOVA");
	});

	test("an Approved ticket's row says on NOVA once NOVA starts it, without a page reload [FOX-264 AC4]", async () => {
		const { w, page } = await world();
		const id = await yieldReady(w, "Starts while the list is open");
		await reloadTickets(page);
		await ticketRow(page, id).waitFor();
		await showsNoRunner(page, id, "Approved");
		await page.evaluate(() => {
			(window as Window & { sameLoad?: boolean }).sameLoad = true;
		});

		w.relay.setCaps("nova", { tickets: true });
		await waitFor(
			async () => (await lineOf(page, id)).status === "Running",
			"the open list shows the ticket Running",
		);
		await showsRunner(page, id, "Running", "NOVA");
		assert.equal(
			await page.evaluate(
				() => (window as Window & { sameLoad?: boolean }).sameLoad,
			),
			true,
			"the page was not reloaded",
		);
	});
});
