/**
 * What the Tickets tab shows while it waits for the ticket list (FOX-298): a
 * paired page, and a hub that holds its answer to the list back while it
 * answers everything else.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import { type HttpHold, holdHttp } from "./busy.ts";
import {
	type RepoWorld,
	repoPage,
	repoReady,
	repoUnsigned,
	repoWorld,
} from "./repo-world.ts";
import { button, ticketDetail, ticketHead } from "./tickets-ui.ts";
import { sleep, waitFor } from "./util.ts";

const REPO = { name: "other-repo", path: "work/other-repo" };
const LIST = "/admin/api/tickets";
/** For something to show that needs no slow answer. */
const SHOWS_MS = 5000;

/** A world with one repo; its runner (not started yet) starts no ticket by itself. */
export async function loadsWorld() {
	const w = await repoWorld();
	repoUnsigned(w, REPO);
	await writeFile(
		join(w.paths.stateDir, "settings.json"),
		JSON.stringify({ autoStart: false }),
		{ mode: 0o600 },
	);
	return w;
}

/** An approved ticket. */
export const newTicket = (w: RepoWorld, title: string) =>
	repoReady(w, title, REPO.name);

/** The paired page loaded anew at ticket `id`. */
export async function gotoTicket(page: Page, id: number) {
	await page.goto(`/admin#/tickets/FOX-${id}`);
	await page.reload();
}

/** A paired page showing ticket `id`. */
export async function pageAtTicket(w: RepoWorld, id: number) {
	const page = await repoPage(w);
	await gotoTicket(page, id);
	await ticketHead(page, id).waitFor();
	return page;
}

/** A hub that answers a page's reads of the ticket list only once `release` is called. */
export class HeldList {
	readonly #hold: HttpHold;

	private constructor(hold: HttpHold) {
		this.#hold = hold;
	}

	static async start(page: Page) {
		return new HeldList(await holdHttp(page, "GET", new RegExp(`^${LIST}$`)));
	}

	/** Reads of the list held; until `release`, they wait for their answer. */
	get waiting() {
		return this.#hold.seen.length;
	}

	/** Answers them, and every later one at once. */
	release() {
		return this.#hold.stop();
	}

	/** Ticket `id`'s title and story show although the list is still held. */
	async showsWithout(page: Page, id: number, title: string) {
		await waitFor(() => this.waiting > 0, "the page asks for the list");
		const story = ticketDetail(page).locator(".card-story .md");
		const shown = await waitFor(
			async () =>
				(await ticketHead(page, id).isVisible()) &&
				((await story.textContent()) ?? "").includes(title),
			"",
			SHOWS_MS,
		).catch(() => false);
		const pane = (await ticketDetail(page).allInnerTexts()).join("");
		assert.ok(
			shown,
			`FOX-${id}'s content does not show in ${SHOWS_MS} ms while the list is out (${this.waiting} list reads waiting); its pane: ${JSON.stringify(pane.slice(0, 200))}`,
		);
		assert.ok(this.waiting > 0, "the list is still out");
	}
}

/** What the open ticket's pane says, and whether its Start can be pressed. */
export async function paneSays(page: Page) {
	const start = button(ticketDetail(page), "Start");
	const text = (await ticketDetail(page).allInnerTexts()).join("");
	const canStart = (await start.count()) > 0 && (await start.isEnabled());
	return { text, canStart };
}

/** Everything `paneSays` over the next `ms`. */
export async function paneOver(page: Page, ms: number) {
	const seen: Awaited<ReturnType<typeof paneSays>>[] = [];
	const end = performance.now() + ms;
	do {
		seen.push(await paneSays(page));
		await sleep(50);
	} while (performance.now() < end);
	return seen;
}
