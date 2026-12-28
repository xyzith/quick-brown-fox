/**
 * FOX-214 end to end, the queue: one runner runs the Accepts of one repo one
 * at a time in the order they were pressed, each from its squash until its
 * result is at the hub; a failed one or a hub its deploy restarted does not
 * stop the next. The ticket detail (headless Chromium) tells a queued
 * Accept from a running one. Each test its own world
 * (fixtures/finish-world.ts) whose deploys wait until the test ends them
 * (fixtures/accept-ctl.ts).
 */
import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import type { Page } from "playwright";
import { controlSocket } from "../src/paths.ts";
import {
	AcceptCtl,
	acceptFailures,
	CTL_DEPLOY,
} from "./fixtures/accept-ctl.ts";
import { ownerHeaders } from "./fixtures/access.ts";
import {
	type AdminPage,
	closeBrowser,
	launchBrowser,
	openAdmin,
	pairInPage,
} from "./fixtures/browser.ts";
import {
	assertBusy,
	assertNotBusy,
	lookHelpers,
	lookOf,
} from "./fixtures/busy.ts";
import {
	type FinishWorld,
	finishDevice,
	finishDone,
	finishHandIn,
	finishHandInAgain,
	finishHolds,
	finishHubReboot,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishUpMain,
	finishWorld,
} from "./fixtures/finish-world.ts";
import {
	button,
	openTicket,
	ticketDetail,
	ticketHead,
} from "./fixtures/tickets-ui.ts";
import { git, sleep, waitFor } from "./fixtures/util.ts";

const ACCEPT = "Accept (merge + deploy)";
const QUEUED = "Queued: waiting for another Accept of this repo to finish";
const RUNNING = "Accept is running";

let ctl: AcceptCtl | undefined;
let pages: AdminPage[] = [];

before(async () => {
	await finishSetup("fox-e2e-accept-queue-", { web: true });
	await launchBrowser().catch(() => {});
});

afterEach(async () => {
	await ctl?.end();
	ctl = undefined;
	for (const p of pages) await p.context.close().catch(() => {});
	pages = [];
	await finishTeardown();
});

after(closeBrowser);

/** A world with NOVA up whose deploys wait for the test. */
async function heldWorld() {
	const c = await AcceptCtl.make();
	ctl = c;
	const w = await finishWorld({
		seed: c.seed({ holdDeploys: true }),
		deploy: CTL_DEPLOY,
	});
	await finishRunner(w, "nova");
	return { w, c };
}

/** A hand-in on NOVA that writes `<name>.txt`; its id. */
const handIn = async (w: FinishWorld, name: string) =>
	(await finishHandIn(w, "nova", `Add ${name}`, `${name}.txt`, `${name}\n`)).id;

const subjects = (repo: string) => git(repo, "log", "--format=%s", "main");

const deploying = (c: AcceptCtl, id: number, ms?: number) =>
	waitFor(
		async () => (await c.deploys()).includes(id),
		`the deploy of ${id} starts`,
		ms,
	);

/** Ticket `id` (titled `Add <name>`) has not begun: not squashed on either main, not deployed. */
async function notBegun(
	w: FinishWorld,
	c: AcceptCtl,
	id: number,
	name: string,
) {
	assert.ok(
		!subjects(w.clones.nova).includes(`Add ${name}`),
		`${name} is not squashed on the runner's main while another Accept runs`,
	);
	assert.ok(
		!subjects(w.up).includes(`Add ${name}`),
		`${name} is not on fox-sync's main while another Accept runs`,
	);
	assert.ok(
		!(await c.deploys()).includes(id),
		`${name} is not deploying while another Accept runs`,
	);
	return true;
}

/** Which tickets' Accept reports reached the hub, repeats folded. */
const reported = (w: FinishWorld) =>
	w.ops
		.filter((o) => o.op === "accept")
		.map((o) => o.ticket)
		.filter((t, i, all) => t !== all[i - 1]);

const failed = (w: FinishWorld, id: number) =>
	waitFor(() => acceptFailures(w, id)[0], `an Accept failed note on ${id}`);

test("two Accepts of one repo pressed in a row: the second begins (squash included) only once the first has deployed and reported, and both are done in the order pressed [FOX-214 AC1]", async () => {
	const { w, c } = await heldWorld();
	const d = await finishDevice(w);
	// Pressed against the order of their ids: the press decides.
	const second = await handIn(w, "second");
	const first = await handIn(w, "first");
	await d.accept(finishTicket(w, first));
	await d.accept(finishTicket(w, second));
	await deploying(c, first);
	await finishHolds(
		() => notBegun(w, c, second, "second"),
		"the second waits",
		1500,
	);
	assert.equal(finishTicket(w, first).status, "review", "still deploying");
	await c.endDeploy(first);
	await deploying(c, second);
	assert.equal(
		finishTicket(w, first).status,
		"done",
		"the first is done at the hub before the second gets to its deploy",
	);
	assert.equal(finishTicket(w, second).status, "review");
	await c.endDeploy(second);
	await finishDone(w, second);
	assert.deepEqual(await c.deploys(), [first, second]);
	assert.deepEqual(
		reported(w),
		[first, second],
		"every report of the first came before any of the second",
	);
	const [top, next] = subjects(w.up).split("\n");
	assert.match(top ?? "", /Add second/);
	assert.match(next ?? "", /Add first/);
	assert.equal(git(w.clones.nova, "rev-parse", "main"), finishUpMain(w));
});

test("the first one's deploy takes the hub down and ends while it is away: the queued one waits for the hub, then merges, deploys and is done, with no hub not connected failure [FOX-214 AC2]", async () => {
	const { w, c } = await heldWorld();
	const d = await finishDevice(w);
	const first = await handIn(w, "first");
	const second = await handIn(w, "second");
	await d.accept(finishTicket(w, first));
	await deploying(c, first);
	await d.accept(finishTicket(w, second));
	await finishHolds(
		() => notBegun(w, c, second, "second"),
		"the second waits",
		500,
	);
	await finishHubReboot(w, async () => {
		await c.endDeploy(first);
		await waitFor(
			async () => (await c.ended()).includes(first),
			"the first deploy ends with the hub away",
		);
		await sleep(4000);
		// The first one's result is not at the hub yet.
		await notBegun(w, c, second, "second");
	});
	await finishDone(w, first, 40_000);
	await c.endDeploy(second);
	await finishDone(w, second, 40_000);
	assert.deepEqual(await c.deploys(), [first, second], "each deployed once");
	assert.match(subjects(w.up), /Add second/);
	for (const id of [first, second]) {
		assert.deepEqual(acceptFailures(w, id), []);
		for (const e of w.tickets.events(id))
			assert.doesNotMatch(e.text, /hub not connected/i);
	}
});

test("a failed Accept (its deploy, or its merge) stays in review with the reason, and the next one queued starts and finishes all the same [FOX-214 AC3]", async () => {
	const { w, c } = await heldWorld();
	const d = await finishDevice(w);
	const first = await handIn(w, "first");
	const second = await finishHandIn(
		w,
		"nova",
		"Add second",
		"second.txt",
		"second\n",
	);
	const third = await handIn(w, "third");
	// The second fails before its squash: its branch is gone.
	git(w.up, "branch", "-D", second.branch);
	await d.accept(finishTicket(w, first));
	await deploying(c, first);
	await d.accept(finishTicket(w, second.id));
	await d.accept(finishTicket(w, third));
	await finishHolds(
		() => notBegun(w, c, third, "third"),
		"the third waits",
		1000,
	);
	assert.deepEqual(acceptFailures(w, second.id), [], "the second waits too");
	await c.endDeploy(first, 3);
	assert.match(await failed(w, first), /deploy failed \(exit 3/);
	assert.match(await failed(w, second.id), /not found/);
	await deploying(c, third);
	await c.endDeploy(third);
	await finishDone(w, third);
	assert.equal(finishTicket(w, first).status, "review");
	assert.equal(finishTicket(w, second.id).status, "review");
	assert.deepEqual(reported(w), [first, second.id, third]);
	assert.deepEqual(await c.deploys(), [first, third]);
	assert.match(subjects(w.up), /Add third/);
});

test("a ticket sent back and handed in again while its Accept is queued: the new hand-in is not merged, the Accept fails saying so (FOX-214)", async () => {
	const { w, c } = await heldWorld();
	const d = await finishDevice(w);
	const first = await handIn(w, "first");
	const second = await finishHandIn(
		w,
		"nova",
		"Add second",
		"second.txt",
		"second\n",
	);
	await d.accept(finishTicket(w, first));
	await deploying(c, first);
	await d.accept(finishTicket(w, second.id));
	await finishHolds(
		() => notBegun(w, c, second.id, "second"),
		"the second waits",
		500,
	);
	await finishHandInAgain(w, "nova", second, "unseen.txt");
	await c.endDeploy(first);
	assert.match(await failed(w, second.id), /handed in again/);
	assert.equal(finishTicket(w, second.id).status, "review");
	await notBegun(w, c, second.id, "second");
	// Pressed again, now for the new hand-in.
	await c.endDeploy(second.id);
	await d.accept(finishTicket(w, second.id));
	await finishDone(w, second.id);
});

const acceptButton = (page: Page) => button(ticketDetail(page), ACCEPT);
const queuedNote = (page: Page) =>
	ticketDetail(page).locator("span.sub.accept-queued");
const runningNote = (page: Page) =>
	ticketDetail(page).locator("span.sub.accept-running");

/** The open ticket shows a running Accept: busy, its note, no queued note. */
async function showsRunning(page: Page, when: string) {
	await waitFor(
		async () => (await runningNote(page).count()) === 1,
		`the running note ${when}`,
	);
	assert.equal(await runningNote(page).textContent(), RUNNING);
	assert.equal(await queuedNote(page).count(), 0, `not queued ${when}`);
	assertBusy(await lookOf(acceptButton(page)), ACCEPT);
}

/** The open ticket shows a queued Accept: disabled but not busy, its note, no running note. */
async function showsQueued(page: Page, when: string) {
	await waitFor(
		async () => (await queuedNote(page).count()) === 1,
		`the queued note ${when}`,
	);
	assert.equal(await queuedNote(page).textContent(), QUEUED);
	assert.equal(await runningNote(page).count(), 0, `not running ${when}`);
	// The click's own busy look goes once the runner has answered.
	await waitFor(
		async () => (await lookOf(acceptButton(page))).busy !== "true",
		`the queued Accept is not busy ${when}`,
	);
	const look = await lookOf(acceptButton(page));
	assertNotBusy(look, ACCEPT);
	assert.equal(look.disabled, true, `Accept is disabled ${when}`);
	assert.equal(look.text, ACCEPT);
}

test("one Accept running and one queued: each ticket's detail says which, opened or reloaded, and neither Accept can be pressed again; the queued one turns to running when its turn comes [FOX-214 AC4]", async () => {
	await launchBrowser();
	const { w, c } = await heldWorld();
	const a = await openAdmin(w.http, ownerHeaders);
	pages.push(a);
	const { page } = a;
	await pairInPage(page, controlSocket(w.paths.nova), "Playwright FOX-214");
	await lookHelpers(page);
	const first = await handIn(w, "first");
	const second = await handIn(w, "second");
	const press = async (id: number) => {
		await openTicket(page, id);
		assert.equal(await runningNote(page).count(), 0, "not running yet");
		assert.equal(await queuedNote(page).count(), 0, "not queued yet");
		await acceptButton(page).click();
	};
	await press(first);
	await deploying(c, first);
	await showsRunning(page, "after the press");
	await press(second);
	await showsQueued(page, "after the press");
	await finishHolds(
		async () => (await lookOf(acceptButton(page))).disabled,
		"the queued Accept stays disabled",
	);

	await openTicket(page, first);
	await showsRunning(page, "opened again");
	await openTicket(page, second);
	await showsQueued(page, "opened again");

	const reloadAt = async (id: number) => {
		await page.goto(`/admin#/tickets/FOX-${id}`);
		await page.reload();
		await ticketHead(page, id).waitFor();
	};
	await reloadAt(first);
	await showsRunning(page, "after a reload");
	await reloadAt(second);
	await showsQueued(page, "after a reload");

	await c.endDeploy(first);
	await deploying(c, second);
	await showsRunning(page, "once its turn has come");
	await c.endDeploy(second);
	await finishDone(w, second);
	await waitFor(
		async () =>
			(await acceptButton(page).count()) === 0 &&
			(await runningNote(page).count()) === 0 &&
			(await queuedNote(page).count()) === 0,
		"no Accept and no note on a done ticket",
	);
});
