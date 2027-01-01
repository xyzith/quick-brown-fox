/** FOX-357: a ticket session stopped by an error goes on once, then is marked. */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	finishDevice,
	finishRunner,
	finishSetup,
	finishTicket,
} from "./fixtures/finish-world.ts";
import {
	claudeInits,
	idleTicket,
	killClaudes,
	turnOver,
} from "./fixtures/idle-close.ts";
import {
	appears,
	CHAT_MARK,
	chatRow,
	ENDLESS_TURN,
	endingsText,
	failedWith,
	inEndlessTurn,
	progressOf,
	receivedBy,
	receivedCount,
	receivedStays,
	redTag,
	showChats,
	statusOf,
	stopExplained,
	stopNotice,
	stoppedCleanup,
	stoppedPage,
	stoppedWorld,
	TICKET_MARK,
	tellSession,
	ticketMarked,
	ticketUnmarked,
	vanished,
} from "./fixtures/session-stopped.ts";
import { openTicket, ticketRow } from "./fixtures/tickets-ui.ts";
import { emitText } from "./fixtures/turns.ts";
import { waitFor } from "./fixtures/util.ts";

const FIRST = "API Error: 529 the first failure";
const SECOND = "API Error: 500 the second failure";
const THIRD = "API Error: 502 the third failure";

before(() => finishSetup("fox-e2e-stopped-ticket-", { web: true }));
afterEach(stoppedCleanup);
after(closeBrowser);

/** A running ticket whose first turn is over, its page open in the browser. */
async function openedTicket(title: string) {
	const w = await stoppedWorld();
	await finishRunner(w, "nova", { quotaRerunMs: 200 });
	const d = await finishDevice(w);
	const { page, errors } = await stoppedPage(w);
	const { id, sid } = await idleTicket(w, d, title);
	await openTicket(page, id);
	await ticketUnmarked(page, id);
	assert.equal((await receivedBy(w, sid)).length, 1, "only the brief");
	return { w, d, page, errors, id, sid };
}

/** The runner's one message after message `n` was taken, its turn over. */
async function goesOnOnce(
	{ w, d, id, sid }: Awaited<ReturnType<typeof openedTicket>>,
	n: number,
) {
	await receivedCount(w, sid, n + 1);
	await turnOver(w, d, sid);
	await receivedStays(w, sid, n + 1, "one automatic message only");
	assert.equal(statusOf(w, id), "running");
}

describe("a ticket session stopped by an error (FOX-357)", () => {
	test("a turn ends in an error: the runner goes on once, leaves one progress with the reason, and nothing is marked [FOX-357 AC1]", async () => {
		const t = await openedTicket("fails once");
		const { w, d, page, id, sid } = t;
		const notes = progressOf(w, id).length;
		await tellSession(d, sid, endingsText(failedWith(FIRST)));
		await goesOnOnce(t, 2);
		const added = progressOf(w, id).slice(notes);
		assert.equal(added.length, 1, `one progress: ${added.join(" | ")}`);
		assert.ok(added[0].includes(FIRST), `it has the reason: ${added[0]}`);
		await ticketUnmarked(page, id);
		await showChats(page);
		await appears(chatRow(page, sid));
		assert.equal(await redTag(chatRow(page, sid), CHAT_MARK).count(), 0);
		assert.deepEqual(t.errors, []);
	});

	test("claude ends by itself in a turn: it goes on once in a resumed claude, with one progress and no mark [FOX-357 AC1]", async () => {
		const t = await openedTicket("dies once");
		const { w, d, page, id, sid } = t;
		const notes = progressOf(w, id).length;
		await tellSession(d, sid, endingsText("exit"));
		await goesOnOnce(t, 2);
		const inits = await claudeInits(w, "nova", sid);
		assert.equal(inits.at(-1)?.resumed, true, "claude started with --resume");
		assert.equal(progressOf(w, id).length, notes + 1, "one progress");
		await ticketUnmarked(page, id);
	});

	test("after a turn that ended normally, another error is gone on from once again [FOX-357 AC1]", async () => {
		const t = await openedTicket("fails, works, fails");
		const { w, d, page, id, sid } = t;
		const notes = progressOf(w, id).length;
		await tellSession(d, sid, endingsText(failedWith(FIRST)));
		await goesOnOnce(t, 2);
		await tellSession(d, sid, endingsText(failedWith(SECOND)));
		await goesOnOnce(t, 4);
		const added = progressOf(w, id).slice(notes);
		assert.equal(added.length, 2, `one progress each: ${added.join(" | ")}`);
		assert.ok(added[1].includes(SECOND), added[1]);
		await ticketUnmarked(page, id);
	});

	test("claude ends in a turn while the runner prepares to shut down: marked and nothing sent, then it goes on once when auto-start resumes [FOX-357 AC1]", async () => {
		const t = await openedTicket("dies while preparing");
		const { w, d, page, id, sid } = t;
		await tellSession(d, sid, ENDLESS_TURN);
		await inEndlessTurn(w, sid);
		const off = await d.command("runner.shutdown", {}, undefined, "nova");
		assert.equal(off.ok, true, off.error ?? "");
		await killClaudes(w, "nova");
		await ticketMarked(page, id);
		await receivedStays(w, sid, 2, "nothing sent while preparing");

		const notes = progressOf(w, id).length;
		const on = await d.command(
			"runner.autostart",
			{ on: true },
			undefined,
			"nova",
		);
		assert.equal(on.ok, true, on.error ?? "");
		await goesOnOnce(t, 2);
		assert.equal(progressOf(w, id).length, notes + 1, "one progress");
		await vanished(
			redTag(ticketRow(page, id), TICKET_MARK),
			"the ticket's mark",
		);
	});

	test("the automatic turn errors too: no more messages, and without a reload the row and the page show Session stopped with reason, time and chat link; still running [FOX-357 AC2]", async () => {
		const { w, d, page, errors, id, sid } = await openedTicket("fails twice");
		const from = Date.now();
		await tellSession(
			d,
			sid,
			endingsText(failedWith(FIRST), failedWith(SECOND)),
		);
		await receivedCount(w, sid, 3);
		await ticketMarked(page, id);
		await stopExplained(page, sid, SECOND, from, Date.now());
		await receivedStays(w, sid, 3, "no second automatic message");
		assert.equal(statusOf(w, id), "running");

		// No turn has ended normally since, so the owner's own turn gets no automatic one.
		await tellSession(d, sid, endingsText(failedWith(THIRD)));
		await appears(stopNotice(page, THIRD));
		await receivedStays(w, sid, 4, "nothing sent after the owner's turn");
		await ticketMarked(page, id);
		assert.deepEqual(errors, []);
	});

	test("a turn refused by Claude's safeguards: nothing is sent, the ticket is blocked as before and marked with the reason [FOX-357 AC3]", async () => {
		const { w, d, page, id, sid } = await openedTicket("refused");
		const refusal = {
			type: "system",
			subtype: "model_refusal_no_fallback",
			original_model: "claude-test",
			api_refusal_category: "reasoning_extraction",
		};
		await tellSession(
			d,
			sid,
			`${emitText([refusal])}\n${endingsText(
				failedWith("API Error: Claude's safeguards flagged this message"),
			)}`,
		);
		await waitFor(() => statusOf(w, id) === "blocked", "the ticket is blocked");
		assert.equal(finishTicket(w, id).blocker?.where, "Claude safeguards");
		await turnOver(w, d, sid);
		await receivedStays(w, sid, 2, "no automatic message");
		await ticketMarked(page, id);
		await appears(stopNotice(page, /safeguards/i));
	});

	/** Nothing is sent or marked for the ticket, here or in the chat list. */
	async function leftAlone(
		{ w, page, id, sid }: Awaited<ReturnType<typeof openedTicket>>,
		notes: number,
	) {
		await receivedStays(w, sid, 2, "nothing sent");
		assert.equal(progressOf(w, id).length, notes, "no further progress");
		assert.equal(statusOf(w, id), "running");
		await ticketUnmarked(page, id);
		await showChats(page);
		await appears(chatRow(page, sid));
		assert.equal(await chatRow(page, sid).getByText(CHAT_MARK).count(), 0);
	}

	test("a turn refused by the quota limit with its resume scheduled: no mark, nothing sent [FOX-357 AC7]", async () => {
		const t = await openedTicket("quota");
		const { w, d, id, sid } = t;
		await tellSession(d, sid, "REJECT 3600");
		await waitFor(
			() => w.live.nova?.quota.resumes.some((r) => r.sessionId === sid),
			"the scheduled resume",
		);
		await turnOver(w, d, sid);
		await leftAlone(t, progressOf(w, id).length);
	});

	test("the owner interrupts the turn: no mark, nothing sent [FOX-357 AC7]", async () => {
		const t = await openedTicket("interrupted");
		const { w, d, id, sid } = t;
		const notes = progressOf(w, id).length;
		await tellSession(d, sid, ENDLESS_TURN);
		await inEndlessTurn(w, sid);
		await d.request("session.interrupt", { sessionId: sid });
		await turnOver(w, d, sid);
		await leftAlone(t, notes);
	});
});
