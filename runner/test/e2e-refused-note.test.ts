/** FOX-391: what the owner signed for a start that the runner then refused stays on the ticket until a session gets it. */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { signAuthorization } from "@fox/shared";
import { type AdminPage, closeBrowser } from "./fixtures/browser.ts";
import { moveTicket } from "./fixtures/cancel-cleanup.ts";
import { backBlock, backReceived, backTicket } from "./fixtures/come-back.ts";
import {
	type FinishWorld,
	finishSetup,
	finishTeardown,
	finishTicket,
} from "./fixtures/finish-world.ts";
import { autoStart } from "./fixtures/reassign.ts";
import {
	refusedBox,
	refusedBreakSync,
	refusedBySync,
	refusedPage,
	refusedRepairSync,
	refusedShown,
	refusedUnblock,
	refusedWorld,
} from "./fixtures/refused-start.ts";
import { button, openTicket, ticketDetail } from "./fixtures/tickets-ui.ts";

const A = "NOTE-ALPHA: keep the brass base";
const C = "NOTE-CHARLIE: and a linen shade";
const SHORT = { timeout: 5000 };

let admin: AdminPage | undefined;

before(() => finishSetup("fox-e2e-refused-note-", { web: true }));
afterEach(async () => {
	await admin?.context.close().catch(() => {});
	admin = undefined;
	await finishTeardown();
});
after(() => closeBrowser());

/** A draft the owner approves on the page with note A. */
async function approve(w: FinishWorld) {
	const { id } = w.tickets.create(
		{
			title: "a desk lamp",
			repo: "fox",
			story: "As the owner, I want a desk lamp.",
			acceptance: ["Given dusk, Then the lamp is lit"],
		},
		"user",
	);
	admin = await refusedPage(w);
	const { page } = admin;
	await openTicket(page, id);
	await ticketDetail(page).locator("input.approve-input").fill(A, SHORT);
	await button(ticketDetail(page), "Approve").click(SHORT);
	return { page, id };
}

/** Approved with note A, auto-start paused; the owner presses Start with `extra` and the runner refuses. */
async function refusedStart(extra: string) {
	const { w, d } = await refusedWorld();
	await autoStart(w, d, "nova", false);
	const { page, id } = await approve(w);
	const detail = ticketDetail(page);
	await detail
		.getByText(`Signed extra instructions: ${A}`, { exact: true })
		.waitFor(SHORT);
	assert.equal(finishTicket(w, id).status, "ready");
	refusedBreakSync(w);
	await detail.locator("[name=extra]").fill(extra, SHORT);
	await button(detail, "Start").click(SHORT);
	await refusedBySync(w, page, id, 0);
	return page;
}

describe("the owner's words after the runner refused the start (FOX-391)", () => {
	test("an answer of several lines, refused, then Unblock: the session gets it to the letter, line breaks included [FOX-391 AC4]", async () => {
		const answer =
			"Use the second one.\n\nBut change:\n  - the shade: linen\n  - the cord: <black> & short";
		const { w, d } = await refusedWorld();
		const t = await backTicket(w, d.key);
		await backBlock(t, "The shade", "Which shade?");
		admin = await refusedPage(w);
		const { page } = admin;
		await openTicket(page, t.id);
		await refusedShown(page, "Which shade?");
		refusedBreakSync(w);
		await moveTicket(w, t.id, "ready", {
			authorization: await signAuthorization(t.key, finishTicket(w, t.id), {
				prompt: answer,
			}),
		});
		await refusedBySync(w, page, t.id, 1);
		refusedRepairSync(w);
		await refusedUnblock(page);
		const got = (await backReceived(t, 2)).answer;
		assert.equal(got, answer);
		assert.ok(got.includes("\n") && !got.includes("\r"));
	});

	test("Start pressed with more instructions and refused: the box holds the signed ones, then those [FOX-391 AC6]", async () => {
		const page = await refusedStart(C);
		const text = await refusedBox(page).inputValue(SHORT);
		assert.deepEqual(text.split(/\s*\n\s*/), [A, C], "the Unblock box");
	});

	test("Start pressed with nothing typed and refused: the box holds only the signed instructions [FOX-391 AC6]", async () => {
		const page = await refusedStart("");
		assert.equal(await refusedBox(page).inputValue(SHORT), A);
	});
});
