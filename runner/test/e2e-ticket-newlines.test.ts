/**
 * FOX-290 in the page (headless Chromium): the ticket detail shows what a
 * session or the owner wrote over several lines (blocker, decision, followup,
 * manual step) with its line breaks and blank lines, as plain text.
 */

import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import type { Page } from "playwright";
import { controlSocket } from "../src/paths.ts";
import { agentPage } from "./fixtures/agents.ts";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	finishReady,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { openTicket, ticketDetail } from "./fixtures/tickets-ui.ts";

const SESSION = "00000000-0000-4000-8000-000000000290";

/** A text over several lines, with a blank one; `name` keeps each text apart. */
const multiline = (name: string) =>
	`${name} intro:\n1. ${name} first\n2. ${name} second\n\n${name} last`;

/** A page paired with NOVA, and a ticket `SESSION` runs there. */
async function runningTicket(title: string) {
	const w = await finishWorld();
	await finishRunner(w, "nova");
	const { page } = await agentPage(w.http, controlSocket(w.paths.nova), "nova");
	const id = await finishReady(w, title);
	w.tickets.start(id, SESSION, "nova");
	return { page, id, tickets: w.tickets };
}

/** The detail's `box` shows each of `names`' texts on the lines it was written on. */
async function assertShown(page: Page, box: string, ...names: string[]) {
	// biome-ignore lint/performance/useDomNodeTextContent: the rendered line breaks are what is tested
	const text = await ticketDetail(page).locator(box).innerText();
	for (const name of names)
		assert.ok(
			text.includes(multiline(name)),
			`${box} shows the ${name} text with its line breaks: ${JSON.stringify(text)}`,
		);
}

before(() => finishSetup("fox-e2e-ticket-newlines-", { web: true }));
afterEach(finishTeardown);
after(closeBrowser);

describe("multi-line texts in the ticket detail (FOX-290)", () => {
	test("a blocked ticket's need and tried show on the lines they were written on, blank lines included [FOX-290 AC1]", async () => {
		const { page, id, tickets } = await runningTicket("Blocked");
		tickets.sessionOp(id, SESSION, "blocker", {
			where: "a step",
			need: multiline("need"),
			tried: multiline("tried"),
		});
		await openTicket(page, id);
		await assertShown(page, ".blocker", "need", "tried");
	});

	test("a decision's why, a followup's note and a manual step's note show on the lines they were written on [FOX-290 AC2]", async () => {
		const { page, id, tickets } = await runningTicket("Notes");
		tickets.sessionOp(id, SESSION, "decision", {
			what: "Pick one",
			why: multiline("why"),
		});
		tickets.sessionOp(id, SESSION, "followup", {
			title: "Look later",
			note: multiline("followup"),
		});
		tickets.addManualStep(
			id,
			{ title: "Restart it", note: multiline("manual") },
			"user",
		);
		await openTicket(page, id);
		await assertShown(page, ".decision", "why");
		await assertShown(page, ".followup", "followup");
		await assertShown(page, ".manual-step", "manual");
	});
});
