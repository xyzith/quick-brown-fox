/**
 * FOX-296: a page left in the background, or shown while its hub is slow,
 * while tickets and sessions go on changing. Each test its own hub, runner and
 * paired page in headless Chromium (`fixtures/background-page.ts`); hidden
 * means really hidden: no animation frame comes and no animation ends.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { agentTab } from "./fixtures/agents.ts";
import { BackgroundPage, SlowHub } from "./fixtures/background-page.ts";
import { closeBrowser } from "./fixtures/browser.ts";
import { openChat } from "./fixtures/chat-time.ts";
import { within } from "./fixtures/half-open.ts";
import { repoSetup, repoTeardown } from "./fixtures/repo-world.ts";
import { reloadTickets, ticketRow } from "./fixtures/tickets-ui.ts";
import { sleep } from "./fixtures/util.ts";

const OPTS = { timeout: 180_000 };
/** What a page that holds nothing back may still differ by between two measurements. */
const NODES_SLACK = 20;
const HEAP_SLACK_KB = 400;
/** Requests that may wait at once: a few parts of the page each load their own data. */
const MAX_WAITING = 6;
/** For a list to show from a hub that answers in `SLOW_MS`: several answers' time. */
const SLOW_MS = 1500;
const SHOWS_MS = 15_000;

before(() => repoSetup("fox-e2e-background-", { web: true }));
afterEach(repoTeardown);
after(() => closeBrowser());

test(
	"[FOX-296 AC1] what a hidden page holds does not grow with the notices",
	OPTS,
	async (t) => {
		const p = await BackgroundPage.open();
		await reloadTickets(p.page);
		await openChat(p.page, p.session);
		await p.hide();
		const round = async () => {
			await p.notices(300, 20);
			await sleep(1000);
			return p.held();
		};
		const start = await round();
		const half = await round();
		const end = await round();
		const said = JSON.stringify({ start, half, end });
		t.diagnostic(said);
		assert.ok(end.nodes - half.nodes <= NODES_SLACK, `DOM nodes: ${said}`);
		assert.ok(end.heapKB - half.heapKB <= HEAP_SLACK_KB, `heap: ${said}`);
		await p.notReloaded();
	},
);

test(
	"[FOX-296 AC2] a hidden page's requests to a slow hub do not pile up",
	OPTS,
	async (t) => {
		const p = await BackgroundPage.open();
		await p.hide();
		const hub = await SlowHub.start(p.page, 3000);
		const few = await hub.peakOver(() => p.notices(15, 50));
		const many = await hub.peakOver(() => p.notices(45, 50));
		const said = `at most ${few} waited over 15 notices, ${many} over 45`;
		t.diagnostic(said);
		assert.ok(few > 0, "the page asked the hub");
		assert.ok(Math.max(few, many) <= MAX_WAITING, said);
		assert.ok(many <= few + 2, said);
	},
);

test(
	"[FOX-296 AC3] the Tickets tab shows its list, and later changes, while notices outrun a slow hub",
	OPTS,
	async (t) => {
		const p = await BackgroundPage.open();
		const [first] = p.tickets;
		await SlowHub.start(p.page, SLOW_MS);
		const storm = p.keepNoticing(200);
		/** How long until ticket `id` is in the list, and the notices sent by then. */
		const shows = async (id: number) => {
			const from = performance.timeOrigin + performance.now();
			const ms = await within(from, SHOWS_MS, () =>
				ticketRow(p.page, id).isVisible(),
			);
			return { ms, sent: storm.sent };
		};
		let list: Awaited<ReturnType<typeof shows>>;
		let change: typeof list;
		let added: number;
		try {
			// Loaded anew, so it has no list from before.
			await p.page.reload();
			await agentTab(p.page, "Tickets");
			list = await shows(first);
			added = await p.newTicket("Written while notices come");
			change = await shows(added);
		} finally {
			await storm.stop();
		}
		const said = JSON.stringify({ list, change, sentInAll: storm.sent });
		t.diagnostic(said);
		assert.ok(storm.sent > change.sent, "notices came all the while");
		// Nothing but the notices kept the list away.
		await ticketRow(p.page, first).waitFor({ timeout: SHOWS_MS });
		await ticketRow(p.page, added).waitFor({ timeout: SHOWS_MS });
		assert.ok(list.ms !== undefined, `the list never showed: ${said}`);
		assert.ok(change.ms !== undefined, `the change never showed: ${said}`);
	},
);
