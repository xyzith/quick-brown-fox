/** FOX-357: sessions whose turns end in an error, and the marks the page shows for them. */
import assert from "node:assert/strict";
import { hhmm } from "@fox/shared";
import type { Locator, Page } from "playwright";
import type { DeviceClient } from "../../src/devtools/device.ts";
import { controlSocket } from "../../src/paths.ts";
import { agentPage, agentTab } from "./agents.ts";
import type { AdminPage } from "./browser.ts";
import {
	type FinishWorld,
	finishHolds,
	finishTeardown,
	finishTicket,
	finishWorld,
} from "./finish-world.ts";
import { killClaudes } from "./idle-close.ts";
import { sessionOut } from "./reassign.ts";
import { ticketDetail, ticketRow } from "./tickets-ui.ts";
import { jsonLines } from "./turns.ts";
import { sleep, waitFor } from "./util.ts";

export { artProgress as progressOf } from "./art.ts";

/** A turn that never ends within a test (fake claude). */
export const ENDLESS_TURN = "SLEEP 3600000";
const SHOW_MS = 8_000;

/** How a turn ends: null normally, "exit" claude dies in it, else its result line's fields. */
export type TurnEnding = object | "exit" | null;

/** An error result the way the CLI reports a failed turn: subtype success, the message in `result`. */
export const failedWith = (result: string) => ({
	subtype: "success",
	is_error: true,
	result,
});

/** A message to fake claude: this turn and the ones after it end like this. */
export const endingsText = (...endings: TurnEnding[]) =>
	`ENDINGS ${Buffer.from(JSON.stringify(endings)).toString("base64")}`;

let world: FinishWorld | undefined;
const pages: AdminPage[] = [];

export async function stoppedWorld(
	novaLimit = 1,
	o?: Parameters<typeof finishWorld>[0],
) {
	world = await finishWorld(o);
	world.relay.setLimits({ nova: novaLimit, rho: 1 });
	return world;
}

/** `afterEach`: pages, world, and the claudes an endless turn left. */
export async function stoppedCleanup() {
	const w = world;
	world = undefined;
	for (const a of pages.splice(0)) await a.context.close();
	let down = false;
	const teardown = finishTeardown().finally(() => {
		down = true;
	});
	// Stopping the runner waits for its claudes, an endless turn too.
	while (w && !down) {
		await killClaudes(w, "nova");
		await sleep(100);
	}
	await teardown;
	if (w) await killClaudes(w, "nova");
}

/** A page paired with NOVA. */
export async function stoppedPage(w: FinishWorld) {
	const a = await agentPage(w.http, controlSocket(w.paths.nova), "nova");
	pages.push(a);
	return a;
}

interface OutLine {
	type?: string;
	message?: { content?: string | { text?: string }[] };
}

function saidIn(l: OutLine) {
	const c = l.type === "user" ? l.message?.content : undefined;
	return typeof c === "string"
		? c
		: (c ?? []).map((b) => b.text ?? "").join("");
}

const outLines = async (w: FinishWorld, sid: string) => {
	const text = await sessionOut(w, "nova", sid);
	return jsonLines(text.slice(0, text.lastIndexOf("\n") + 1)) as OutLine[];
};

/** The messages the session's claude received, in order. */
export const receivedBy = async (w: FinishWorld, sid: string) =>
	(await outLines(w, sid))
		.map(saidIn)
		.filter((t) => t && !t.startsWith("[Request interrupted"));

export const receivedCount = (w: FinishWorld, sid: string, n: number) =>
	waitFor(
		async () => (await receivedBy(w, sid)).length >= n,
		`${sid} received ${n} messages`,
		SHOW_MS,
	);

/** For a while, claude has received exactly `n` messages. */
export const receivedStays = (
	w: FinishWorld,
	sid: string,
	n: number,
	what: string,
) =>
	finishHolds(
		async () => (await receivedBy(w, sid)).length === n,
		`${what} (${n} messages)`,
		1_500,
	);

/** Claude took the endless message and has given no result since. */
export const inEndlessTurn = (w: FinishWorld, sid: string) =>
	waitFor(async () => {
		const lines = await outLines(w, sid);
		const at = lines.findLastIndex((l) => saidIn(l).includes(ENDLESS_TURN));
		return at >= 0 && !lines.slice(at).some((l) => l.type === "result");
	}, `${sid} in its endless turn`);

export async function tellSession(
	d: DeviceClient,
	sessionId: string,
	text: string,
) {
	const a = await d.command(
		"session.send",
		{ sessionId, text },
		undefined,
		"nova",
	);
	assert.equal(a.ok, true, a.error ?? "");
}

/** A red tag (<fox-tag tone="bad">) in `scope` saying exactly `text`. */
export const redTag = (scope: Locator, text: string) =>
	scope
		.locator('fox-tag[tone="bad"]')
		.filter({ hasText: new RegExp(`^\\s*${text}\\s*$`) });

export const TICKET_MARK = "Session stopped";
export const CHAT_MARK = "Stopped: error";

export const chatRow = (page: Page, sid: string) =>
	page.locator(
		`fox-app main > fox-chat nav.sessions button.session[data-session="${sid}"]`,
	);

/** The Chat tab's list. */
export const showChats = (page: Page) => agentTab(page, "Chat");

/** Waits until `l` is on screen. */
export const appears = (l: Locator) =>
	l.first().waitFor({ state: "visible", timeout: SHOW_MS });

export const vanished = (l: Locator, what: string) =>
	waitFor(async () => (await l.count()) === 0, `${what} gone`, SHOW_MS);

/** Ticket `id`'s open detail and its list row carry the red mark. */
export async function ticketMarked(page: Page, id: number) {
	await appears(redTag(ticketRow(page, id), TICKET_MARK));
	await appears(ticketDetail(page).getByText(TICKET_MARK));
}

export async function ticketUnmarked(page: Page, id: number) {
	assert.equal(await ticketRow(page, id).count(), 1, "the ticket is listed");
	assert.equal(
		await ticketRow(page, id).getByText(TICKET_MARK).count(),
		0,
		"no mark on the ticket's row",
	);
	assert.equal(
		await ticketDetail(page).getByText(TICKET_MARK).count(),
		0,
		"no mark on the ticket's page",
	);
}

/** The smallest part of the open ticket page that holds both the mark and `reason`. */
export const stopNotice = (page: Page, reason: string | RegExp) =>
	ticketDetail(page)
		.locator("*")
		.filter({ hasText: TICKET_MARK })
		.filter({ hasText: reason })
		.last();

/** The ticket page says why it stopped, when (between `from` and `to`) and where. */
export async function stopExplained(
	page: Page,
	sid: string,
	reason: string,
	from: number,
	to: number,
) {
	const notice = stopNotice(page, reason);
	await appears(notice);
	const text = (await notice.textContent()) ?? "";
	const times = new Set([hhmm(to)]);
	for (let t = from; t < to; t += 30_000) times.add(hhmm(t));
	assert.ok(
		[...times].some((t) => text.includes(t)),
		`the time it stopped (${[...times]}): ${text}`,
	);
	await appears(notice.locator(`a[href="#/chat/${sid}"]`));
}

export const statusOf = (w: FinishWorld, id: number) =>
	finishTicket(w, id).status;
