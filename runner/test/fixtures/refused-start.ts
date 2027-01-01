/** FOX-391: a start the runner refuses because the base cannot be synced, and what the Unblock box then holds. */
import assert from "node:assert/strict";
import { join } from "node:path";
import type { Page } from "playwright";
import { controlSocket } from "../../src/paths.ts";
import { gateAccount, gateRunner } from "./agent-gates.ts";
import { agentPage } from "./agents.ts";
import type { AdminPage } from "./browser.ts";
import { type FinishWorld, finishTicket, finishWorld } from "./finish-world.ts";
import { button, ticketDetail } from "./tickets-ui.ts";
import { git, waitFor } from "./util.ts";

const SHORT = { timeout: 5000 };

/** NOVA alone, with a claude login of its own. */
export async function refusedWorld() {
	const w = await finishWorld();
	const { d } = await gateRunner(w, "nova", [gateAccount("1")]);
	return { w, d };
}

const pointSync = (w: FinishWorld, url: string) =>
	git(w.clones.nova, "remote", "set-url", "fox-sync", url);
export const refusedBreakSync = (w: FinishWorld) =>
	pointSync(w, join(w.dir, "gone.git"));
export const refusedRepairSync = (w: FinishWorld) => pointSync(w, w.up);

export const refusedPage = (w: FinishWorld): Promise<AdminPage> =>
	agentPage(w.http, controlSocket(w.paths.nova), "nova");

export const refusedBox = (page: Page) =>
	ticketDetail(page).locator("[name=answer]");

/** The runner itself refused to start ticket `id`, with `sessions` sessions made so far; the open page shows it. */
export async function refusedBySync(
	w: FinishWorld,
	page: Page,
	id: number,
	sessions: number,
) {
	await waitFor(
		() => finishTicket(w, id).blocker?.by === "runner",
		`FOX-${id} refused by the runner`,
	);
	const t = finishTicket(w, id);
	assert.equal(t.status, "blocked");
	assert.match(t.blocker?.need ?? "", /^Pre-start sync failed: git fetch/);
	assert.equal(t.sessions.length, sessions, "no session was started for it");
	await refusedShown(page, "Pre-start sync failed");
}

/** The open ticket shows a blocker saying `need`, with its Unblock box. */
export async function refusedShown(page: Page, need: string) {
	await ticketDetail(page)
		.getByText(need)
		.filter({ visible: true })
		.first()
		.waitFor(SHORT);
	await refusedBox(page).waitFor(SHORT);
}

export const refusedUnblock = (page: Page) =>
	button(ticketDetail(page), "Unblock").click(SHORT);
