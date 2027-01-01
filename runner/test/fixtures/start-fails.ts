/**
 * FOX-370: a claude that cannot be opened. A link in the runner's claude
 * config dir, under a name the runner does not know, makes it refuse every
 * sandbox for a claude session, so the spawn itself fails; a claude already
 * running goes on, and taking the link away repairs it.
 */
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import {
	type FinishWorld,
	finishDevice,
	finishRunner,
} from "./finish-world.ts";
import { claudeConfigOf, idleTicket } from "./idle-close.ts";
import {
	appears,
	CHAT_MARK,
	chatRow,
	receivedStays,
	redTag,
	showChats,
	statusOf,
	stopExplained,
	stoppedPage,
	ticketMarked,
	ticketUnmarked,
} from "./session-stopped.ts";
import { openTicket } from "./tickets-ui.ts";
import { waitFor } from "./util.ts";

type Options = NonNullable<Parameters<typeof finishRunner>[2]>;

/** How a test makes claude fail to open, and the error each try then gives. */
export async function claudeBreaker(w: FinishWorld) {
	const dir = realpathSync(await claudeConfigOf(w, "nova"));
	const link = join(dir, "linked-entry");
	return {
		dir,
		reason: `${link} is a link, which a sandboxed session could replace`,
		breakIt: () => symlink("nowhere", link),
		repair: () => rm(link),
	};
}

type Breaker = Awaited<ReturnType<typeof claudeBreaker>>;

/** NOVA with that config dir; one more try `startRetryMs` after a failed start. */
export const breakableRunner = (
	w: FinishWorld,
	b: Breaker,
	startRetryMs: number,
	o: Options = {},
) =>
	finishRunner(w, "nova", {
		quotaRerunMs: 200,
		claudeConfigDir: b.dir,
		startRetryMs,
		...o,
	});

/** A running ticket whose first turn is over, its page open in the browser. */
export async function openedOn(w: FinishWorld, title: string) {
	const d = await finishDevice(w);
	const { page } = await stoppedPage(w);
	const { id, sid } = await idleTicket(w, d, title);
	await openTicket(page, id);
	await ticketUnmarked(page, id);
	return { d, page, id, sid };
}

/** How often NOVA's runner (the one in this process) tried to open a claude for `sid` again. */
export const startTries = (w: FinishWorld, sid: string) =>
	w.logs.nova.filter((l) => l.includes(`resume ${sid} at seq`)).length;

/** The first automatic start was tried and refused with the breaker's reason. */
export const firstStartFailed = (w: FinishWorld, sid: string, b: Breaker) =>
	waitFor(
		() =>
			startTries(w, sid) >= 1 &&
			w.logs.nova.some((l) => l.includes(sid) && l.includes(b.reason)),
		`${sid}: the automatic start failed`,
		20_000,
	);

/**
 * Both tries failed: the marks with the reason, without a reload, and nothing
 * more is sent after the session's two messages, even once claude opens.
 */
export async function markedForGood(
	w: FinishWorld,
	page: Page,
	t: { id: number; sid: string; from: number },
	b: Breaker,
) {
	const { id, sid } = t;
	await ticketMarked(page, id);
	assert.equal(startTries(w, sid), 2, "tried once more before the mark");
	await stopExplained(page, sid, b.reason, t.from, Date.now());
	await showChats(page);
	await appears(redTag(chatRow(page, sid), CHAT_MARK));
	await b.repair();
	await receivedStays(w, sid, 2, "no further automatic message");
	assert.equal(startTries(w, sid), 2, "no further start");
	assert.equal(statusOf(w, id), "running");
}

/** No stop mark on the ticket or in the chat list. */
export async function noMark(
	w: FinishWorld,
	page: Page,
	{ id, sid }: { id: number; sid: string },
) {
	assert.equal(statusOf(w, id), "running");
	await ticketUnmarked(page, id);
	await showChats(page);
	await appears(chatRow(page, sid));
	assert.equal(await chatRow(page, sid).getByText(CHAT_MARK).count(), 0);
}
