/**
 * What makes the Tickets tab load, and what it shows meanwhile (FOX-298): a
 * world whose runner has tickets with costs in its session logs, the ticket
 * notices and list loads a page gets, and a hub that holds its answer to the
 * ticket list back while it answers everything else.
 */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page, Route } from "playwright";
import { endedChat } from "./chat-time.ts";
import {
	type RepoWorld,
	repoPage,
	repoReady,
	repoRunner,
	repoTicket,
	repoUnsigned,
	repoWorld,
} from "./repo-world.ts";
import { ticketDetail, ticketHead } from "./tickets-ui.ts";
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

// ---- costs ----

/** A turn's `result` line; both totals are the session's so far, as claude writes them. */
export const resultLine = (usd: number, cacheRead: number) => ({
	type: "result",
	subtype: "success",
	total_cost_usd: usd,
	modelUsage: {
		"claude-fake": {
			inputTokens: 100,
			cacheCreationInputTokens: 1000,
			cacheReadInputTokens: cacheRead,
			outputTokens: 10,
			costUSD: usd,
		},
	},
});

/** A ticket in review whose one session, on this runner, cost `usd`; its log's path too. */
export async function ranTicket(w: RepoWorld, title: string, usd: number) {
	const id = await newTicket(w, title);
	const session = await endedChat(w.paths.stateDir, w.home, title, [
		resultLine(usd, 5000),
	]);
	const dir = join(w.paths.stateDir, "sessions", session);
	const meta = JSON.parse(await readFile(join(dir, "meta.json"), "utf8"));
	await writeFile(
		join(dir, "meta.json"),
		JSON.stringify({ ...meta, ticket: id }),
	);
	w.tickets.start(id, session, "nova");
	w.tickets.sessionOp(id, session, "status", { status: "review" });
	return { id, usd, log: join(dir, "out.jsonl") };
}

/** The cost reports the hub has taken from runners from now on, by ticket. */
export function costReports(w: RepoWorld) {
	const got: { ticket: number; usd: number }[] = [];
	const take = w.relay.onTicket;
	assert.ok(take);
	w.relay.onTicket = (f, from) => {
		const r = take(f, from);
		if (f.op === "cost" && f.ticket !== undefined)
			got.push({ ticket: f.ticket, usd: Number(f.args.usd) });
		return r;
	};
	return {
		/** Until each of `ids` was reported after `at` reports. */
		all: (ids: number[], at = 0) =>
			waitFor(
				() =>
					ids.every((id) => got.slice(at).some((r) => r.ticket === id)) &&
					got.slice(at),
				`cost reports of tickets ${ids.join(", ")}`,
			),
		get count() {
			return got.length;
		},
	};
}

/** The runner goes and comes back. `away`: what happens while it is off. */
export async function reconnect(w: RepoWorld, away?: () => Promise<unknown>) {
	await w.runner?.stop();
	await waitFor(() => !w.relay.runnerState("nova").online, "nova is offline");
	await away?.();
	await repoRunner(w);
}

// ---- the page ----

const isList = (url: string) => new URL(url).pathname === LIST;

/** The ticket notices the hub sent a page, and how often it asked for the list. */
export class LoadsPage {
	readonly page: Page;
	/** Ticket ids of the notices, in order. */
	readonly notices: number[] = [];
	listLoads = 0;
	#repoNotices = 0;

	private constructor(page: Page) {
		this.page = page;
		page.on("websocket", (ws) => {
			if (!ws.url().endsWith("/admin/ws")) return;
			ws.on("framereceived", ({ payload }) => {
				const f = JSON.parse(String(payload)) as { t?: string; id?: number };
				if (f.t === "tickets") this.notices.push(Number(f.id));
				if (f.t === "repos") this.#repoNotices++;
			});
		});
		page.on("request", (r) => {
			if (isList(r.url())) this.listLoads++;
		});
	}

	/**
	 * A paired page showing ticket `id` and the list. Plain theme (the
	 * default): the mascot, which loads the list too, is not there.
	 */
	static async open(w: RepoWorld, id: number) {
		const p = new LoadsPage(await repoPage(w));
		await p.goto(id);
		await ticketHead(p.page, id).waitFor();
		await p.page.evaluate("window.foxSamePage = true");
		return p;
	}

	/** The page loaded anew at ticket `id`. */
	async goto(id: number) {
		await this.page.goto(`/admin#/tickets/FOX-${id}`);
		await this.page.reload();
	}

	/**
	 * Until all the hub sent before now has reached the page, and the loads it
	 * starts are out: a notice about something else comes after them.
	 */
	async caughtUp(w: RepoWorld) {
		const n = this.#repoNotices;
		w.relay.reposChanged();
		await waitFor(() => this.#repoNotices > n, "the page hears of the repos");
		await sleep(500);
	}

	async notReloaded() {
		assert.equal(await this.page.evaluate("window.foxSamePage"), true);
	}
}

/** A hub that answers a page's reads of the ticket list only once `release` is called. */
export class HeldList {
	#held: Route[] = [];
	#open = false;
	/** The single-ticket reads answered meanwhile. */
	ticketReads = 0;

	static async start(page: Page) {
		const h = new HeldList();
		await page.route(
			(url) => isList(url.href),
			async (route) => {
				if (h.#open) await route.continue();
				else h.#held.push(route);
			},
		);
		page.on("requestfinished", (r) => {
			if (new RegExp(`${LIST}/\\d+$`).test(new URL(r.url()).pathname))
				h.ticketReads++;
		});
		return h;
	}

	/** Reads of the list that wait for their answer. */
	get waiting() {
		return this.#held.length;
	}

	async release() {
		this.#open = true;
		for (const r of this.#held.splice(0)) await r.continue();
	}

	/** Ticket `id`'s title and story show although the list is still held. */
	async showsWithout(page: Page, id: number, title: string) {
		await waitFor(() => this.waiting > 0, "the page asks for the list");
		const story = ticketDetail(page).locator("p.story");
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
			`FOX-${id}'s content does not show in ${SHOWS_MS} ms while the list is out (${this.waiting} list reads waiting, ${this.ticketReads} ticket reads answered); its pane: ${JSON.stringify(pane.slice(0, 200))}`,
		);
		assert.ok(this.waiting > 0, "the list is still out");
	}
}

/** What the open ticket's pane says, and whether its Start can be pressed. */
export async function paneSays(page: Page) {
	const start = ticketDetail(page).getByRole("button", {
		name: "Start",
		exact: true,
	});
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

/** Ticket `id` as stored, what a cost report may change. */
export const costOf = (w: RepoWorld, id: number) => {
	const { costs, costUsd, usage, updatedAt } = repoTicket(w, id);
	return { costs, costUsd, usage, updatedAt };
};
