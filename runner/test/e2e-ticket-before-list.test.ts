/**
 * FOX-298: a ticket opens without waiting for the whole list, and says nothing
 * untrue about what only the list can tell (prerequisites, whether it can
 * start, why it waits) until the list is there. Each test its own hub, runner
 * and paired page in headless Chromium; the hub's answer to the ticket list is
 * held (`HeldList` in `fixtures/ticket-loads.ts`), all others are not.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, afterEach, before, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	type RepoWorld,
	repoRunner,
	repoSetup,
	repoTeardown,
} from "./fixtures/repo-world.ts";
import {
	HeldList,
	LoadsPage,
	loadsWorld,
	newTicket,
	paneOver,
	paneSays,
} from "./fixtures/ticket-loads.ts";
import { ticketHead, ticketRow } from "./fixtures/tickets-ui.ts";
import { eventually } from "./fixtures/usage.ts";
import { waitFor } from "./fixtures/util.ts";

const OPTS = { timeout: 120_000 };
const TITLE = "Opened while the list is slow";
/** What a prerequisite's label may say; "Approved" is a ready one's. */
const LABELS = [
	"not found",
	"Draft",
	"Approved",
	"Running",
	"Blocked",
	"In review",
	"Done",
	"Cancelled",
];

before(() => repoSetup("fox-e2e-before-list-", { web: true }));
afterEach(repoTeardown);
after(() => closeBrowser());

/**
 * Opens approved ticket `id` with the list held, checks it shows and that
 * nothing `wrong` finds is said until the list is released; its page then.
 */
async function openBeforeList(
	w: RepoWorld,
	id: number,
	wrong: (s: Awaited<ReturnType<typeof paneSays>>) => string | false,
) {
	const p = await LoadsPage.open(w, id);
	const list = await HeldList.start(p.page);
	await p.goto(id);
	await list.showsWithout(p.page, id, TITLE);
	for (const s of await paneOver(p.page, 700)) {
		const why = wrong(s);
		assert.ok(!why, `${why} before the list came: ${JSON.stringify(s.text)}`);
	}
	assert.ok(list.waiting > 0, "the list was out all the while");
	assert.equal(await ticketRow(p.page, id).count(), 0, "no list yet");
	await list.release();
	await ticketRow(p.page, id).waitFor({ timeout: 10_000 });
	return p.page;
}

/** The label of prerequisite `dep` that `text` has and that is not `real`. */
const falseLabel = (text: string, dep: number, real: string) =>
	LABELS.find((l) => l !== real && text.includes(`FOX-${dep} (${l})`));

test(
	"[FOX-298 AC3] a ticket whose prerequisite is done shows before the list, not as waiting for it",
	OPTS,
	async () => {
		const w = await loadsWorld();
		const dep = await newTicket(w, "Groundwork");
		w.tickets.start(dep, randomUUID(), "nova");
		w.tickets.sessionOp(dep, "s", "status", { status: "review" });
		w.tickets.setStatusByUser(dep, "done");
		const id = await newTicket(w, TITLE);
		w.tickets.setDependsOn(id, [dep], "user");
		await repoRunner(w);
		const page = await openBeforeList(w, id, ({ text }) => {
			const label = falseLabel(text, dep, "Done");
			if (label) return `the done prerequisite is said to be "${label}"`;
			return (
				text.includes(`Waiting for FOX-${dep}`) &&
				"it is said to wait for the done prerequisite"
			);
		});
		await eventually(async () => {
			const { text, canStart } = await paneSays(page);
			assert.ok(text.includes(`FOX-${dep} (Done)`), text);
			assert.ok(!text.includes(`Waiting for FOX-${dep}`), text);
			assert.ok(canStart, `Start is on: ${text}`);
		});
	},
);

test(
	"[FOX-298 AC3] a ticket whose prerequisite is not done shows before the list, not as ready to start",
	OPTS,
	async () => {
		const w = await loadsWorld();
		const dep = await newTicket(w, "Groundwork");
		const id = await newTicket(w, TITLE);
		w.tickets.setDependsOn(id, [dep], "user");
		await repoRunner(w);
		const page = await openBeforeList(w, id, ({ text, canStart }) => {
			const label = falseLabel(text, dep, "Approved");
			if (label) return `the approved prerequisite is said to be "${label}"`;
			return canStart && "Start is on";
		});
		await eventually(async () => {
			const { text, canStart } = await paneSays(page);
			assert.ok(text.includes(`FOX-${dep} (Approved)`), text);
			assert.ok(text.includes(`Waiting for FOX-${dep} to be done`), text);
			assert.ok(!canStart, `Start is off: ${text}`);
		});
	},
);

test(
	"[FOX-298 AC3] a ticket whose runner is full shows before the list, not as ready to start",
	OPTS,
	async () => {
		const w = await loadsWorld();
		const running = await newTicket(w, "Takes the only place");
		w.tickets.start(running, randomUUID(), "nova");
		w.runners.setLimits({ nova: 1 });
		const id = await newTicket(w, TITLE);
		await repoRunner(w);
		const page = await openBeforeList(
			w,
			id,
			({ canStart }) => canStart && "Start is on",
		);
		await eventually(async () => {
			const { text, canStart } = await paneSays(page);
			assert.ok(text.includes("NOVA is at its limit (1/1)"), text);
			assert.ok(!canStart, `Start is off: ${text}`);
		});
	},
);

test(
	"[FOX-298 AC4] another ticket clicked while the list is loading again shows before that load is done",
	OPTS,
	async () => {
		const w = await loadsWorld();
		const first = await newTicket(w, "Open at first");
		const id = await newTicket(w, TITLE);
		await repoRunner(w);
		const { page } = await LoadsPage.open(w, first);
		await ticketRow(page, id).waitFor();
		const list = await HeldList.start(page);
		const added = await newTicket(w, "Written meanwhile");
		w.relay.ticketChanged(added);
		await waitFor(() => list.waiting > 0, "the page loads the list again");

		await ticketRow(page, id).click();
		await list.showsWithout(page, id, TITLE);
		assert.equal(await ticketRow(page, added).count(), 0, "no new list yet");
		await list.release();
		await ticketRow(page, added).waitFor({ timeout: 10_000 });
		assert.ok(await ticketHead(page, id).isVisible(), "the ticket stays open");
	},
);
