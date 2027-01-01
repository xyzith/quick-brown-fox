/** FOX-396: claude cannot be opened once a ticket session's worktree setup is over. */
import assert from "node:assert/strict";
import type { Page } from "playwright";
import type { AdminPage } from "./browser.ts";
import { finishHolds, finishTicket } from "./finish-world.ts";
import { claudeInits } from "./idle-close.ts";
import { runningOn, sessionDirs } from "./reassign.ts";
import { refusedPage, refusedShown } from "./refused-start.ts";
import { receivedBy, receivedStays, statusOf } from "./session-stopped.ts";
import {
	type CutoffWorld,
	cutoffCleanup,
	cutoffTicket,
	firstIsBrief,
	heldSetupWorld,
	releaseSetup,
} from "./setup-cutoff.ts";
import { breakableRunner, claudeBreaker } from "./start-fails.ts";
import { openTicket } from "./tickets-ui.ts";
import { waitFor } from "./util.ts";

type Held = Pick<CutoffWorld, "w" | "ctl">;
type Breaker = Awaited<ReturnType<typeof claudeBreaker>>;

let admin: AdminPage | undefined;

/** `afterEach`. */
export async function setupStartCleanup() {
	await admin?.context.close();
	admin = undefined;
	await cutoffCleanup();
}

/** waitFor whose error says how ticket `id` and its sessions are. */
function until<T>(
	{ w, ctl }: Held,
	id: number,
	f: () => T | undefined | false | Promise<T | undefined | false>,
	what: string,
) {
	return waitFor(f, what, 15_000).catch(async (e: Error) => {
		const t = finishTicket(w, id);
		const sid = t.sessions.at(-1) ?? "";
		throw new Error(
			[
				`${e.message}; ticket ${t.status}, blocker: ${t.blocker?.need}`,
				`runner log: ${w.logs.nova
					.filter((l) => l.includes(sid))
					.slice(-2)
					.join(" | ")}`,
				`setups started ${(await ctl.setups()).length}, ended ${(await ctl.ended()).length}`,
				`claude starts ${await claudeStarts({ w })}`,
				`ticket log: ${w.tickets
					.events(id)
					.slice(-3)
					.map((x) => x.text)
					.join(" | ")}`,
			].join("; "),
		);
	});
}

/** How many claudes really ran on NOVA, over all its sessions. */
async function claudeStarts({ w }: Pick<Held, "w">) {
	const runs = new Set<string>();
	for (const sid of await sessionDirs(w, "nova"))
		for (const i of await claudeInits(w, "nova", sid)) runs.add(i.run);
	return runs.size;
}

/**
 * Setup number `n` of running ticket `id` is held: claude breaks, the script
 * ends, and the first try to open claude has failed.
 */
export async function failsAfterSetup(
	c: Held,
	b: Breaker,
	id: number,
	n: number,
) {
	const { w, ctl } = c;
	const sid = await runningOn(w, id, "nova");
	await until(
		c,
		id,
		async () => (await ctl.setups()).length === n,
		`setup ${n} runs`,
	);
	const ended = (await ctl.ended()).length;
	await b.breakIt();
	await releaseSetup(ctl);
	await until(
		c,
		id,
		() => w.logs.nova.some((l) => l.includes(sid) && l.includes(b.reason)),
		"the first try to open claude failed",
	);
	assert.equal((await ctl.ended()).length, ended + 1, "after the setup ended");
	assert.equal(await claudeStarts(c), 0, "no claude ran");
}

/** A new ticket whose claude failed to open once, `startRetryMs` before the retry. */
export async function newTicketFails(startRetryMs: number) {
	const c = await heldSetupWorld();
	const b = await claudeBreaker(c.w);
	await breakableRunner(c.w, b, startRetryMs);
	const id = await cutoffTicket(c);
	await failsAfterSetup(c, b, id, 1);
	return { ...c, b, id };
}

/** Ticket `id` becomes blocked and its page says why claude did not open. */
export async function blockedWithReason(
	c: Held,
	b: Breaker,
	id: number,
): Promise<Page> {
	await until(
		c,
		id,
		() => statusOf(c.w, id) === "blocked",
		"the ticket is blocked",
	);
	const need = finishTicket(c.w, id).blocker?.need ?? "";
	assert.ok(need.includes(b.reason), `the blocker gives the reason: ${need}`);
	admin = await refusedPage(c.w);
	await openTicket(admin.page, id);
	await refusedShown(admin.page, b.reason);
	return admin.page;
}

/** For `ms`, ticket `id` stays blocked with no claude started and no second setup. */
export const staysBlocked = (c: Held, id: number, ms: number) =>
	finishHolds(
		async () =>
			statusOf(c.w, id) === "blocked" &&
			(await claudeStarts(c)) === 0 &&
			(await c.ctl.setups()).length === 1,
		"blocked, no claude, no further setup",
		ms,
	);

/** Ticket `id` runs, and its claude, the only one started, got the whole ticket once. */
export async function briefedOnce(c: Held, id: number) {
	const { w } = c;
	const sid = await until(
		c,
		id,
		async () => {
			const t = finishTicket(w, id);
			const last = t.sessions.at(-1);
			return (
				t.status === "running" &&
				last &&
				(await receivedBy(w, last)).length > 0 &&
				last
			);
		},
		"claude got a message",
	);
	await firstIsBrief(w, sid);
	await receivedStays(w, sid, 1, "the ticket only once");
	assert.equal(await claudeStarts(c), 1, "one claude start");
	assert.equal(statusOf(w, id), "running");
}
