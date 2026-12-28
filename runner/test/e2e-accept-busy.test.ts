/**
 * FOX-96 end to end in headless Chromium: the ticket detail's 驗收（merge＋部署）
 * stays busy (FOX-84's look: aria-busy, disabled, spinner, text kept) for
 * the whole 驗收, not only until ticket.accept replies: through the deploy,
 * after a reload or in another paired browser, after a hub restart; it
 * stops being busy when the 驗收 ends (done or failed) or its runner goes
 * away. Each test its own FOX-68 world (fixtures/finish-world.ts) whose
 * repo's deploy script (signed in the hub, FOX-128) runs a committed
 * deploy-wait.sh that waits until the test lets it end (a `go-<run>`
 * file in a control dir holding its exit code).
 */
import assert from "node:assert/strict";
import { link, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, test } from "node:test";
import type { Page } from "playwright";
import { controlSocket } from "../src/paths.ts";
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
	type ButtonLook,
	busyButtons,
	clickAndLook,
	lookHelpers,
	lookOf,
} from "./fixtures/busy.ts";
import {
	type FinishWorld,
	finishDone,
	finishHandIn,
	finishHolds,
	finishHubReboot,
	finishRunner,
	finishRunnerProcess,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { button, openTicket, ticketDetail } from "./fixtures/tickets-ui.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

const ACCEPT = "Accept (merge + deploy)";

let ctl = "";
let pages: AdminPage[] = [];

before(async () => {
	await finishSetup("fox-e2e-accept-busy-", { web: true });
	await launchBrowser().catch(() => {});
});

afterEach(async () => {
	// Every deploy still waiting ends first, so no 驗收 is left reporting.
	await letAllDeploysEnd();
	for (const p of pages) await p.context.close().catch(() => {});
	pages = [];
	await finishTeardown();
});

after(closeBrowser);

/** A `seed`: a deploy-wait.sh that notes each run and waits for its go file. */
const blockingDeploy = (dir: string) => async (work: string) => {
	await writeFile(
		join(work, "deploy-wait.sh"),
		`#!/usr/bin/env bash
ctl=${JSON.stringify(dir)}
n=$(( $(cat "$ctl/runs" 2>/dev/null | wc -l) + 1 ))
echo "$$" >> "$ctl/runs"
while [ ! -e "$ctl/go-$n" ]; do sleep 0.05; done
exit "$(cat "$ctl/go-$n")"
`,
	);
};

/** How many times the deploy has started. */
const deployRuns = async () =>
	(await readFile(join(ctl, "runs"), "utf8").catch(() => ""))
		.split("\n")
		.filter(Boolean).length;

/**
 * Deploy run `n` (1-based) ends with exit `code`. `go-<n>` appears whole
 * (written aside, then linked in), so the script never reads it empty;
 * `link` fails when it is already there, which keeps a code given before.
 */
async function endDeploy(n: number, code: number) {
	const aside = join(ctl, `.go-${n}-${code}`);
	await writeFile(aside, `${code}\n`);
	await link(aside, join(ctl, `go-${n}`)).finally(() => rm(aside));
}

async function letAllDeploysEnd() {
	if (!ctl) return;
	const n = await deployRuns();
	for (let i = 1; i <= n; i++) await endDeploy(i, 0).catch(() => {});
	if (n) await sleep(500);
	ctl = "";
}

/** A world whose repo deploys with the blocking script. */
async function blockingWorld() {
	ctl = await mkdtemp(join(tmpdir(), "fox-fox96-ctl-"));
	return finishWorld({
		seed: blockingDeploy(ctl),
		deploy: "bash deploy-wait.sh",
	});
}

/** A page in a fresh profile, paired with NOVA, with FOX-84's look helpers. */
async function pagePaired(w: FinishWorld, name: string): Promise<Page> {
	const a = await openAdmin(w.http, ownerHeaders);
	pages.push(a);
	await pairInPage(a.page, controlSocket(w.paths.nova), name);
	await lookHelpers(a.page);
	await a.page.addInitScript(watchFirstAccept);
	return a.page;
}

declare global {
	interface Window {
		foxFirstAccept?: ButtonLook;
	}
}

/**
 * In the page (init script): how the 驗收 button looks the moment it is
 * first drawn, in `window.foxFirstAccept`.
 */
// No named inner functions: tsx would wrap them in a helper the page lacks.
const watchFirstAccept = () => {
	new MutationObserver(() => {
		if (window.foxFirstAccept || !window.foxLook) return;
		const b = [...document.querySelectorAll("fox-ticket-detail button")].find(
			(x) => x.textContent === "Accept (merge + deploy)",
		);
		if (b) window.foxFirstAccept = window.foxLook(b);
	}).observe(document, {
		subtree: true,
		childList: true,
		attributes: true,
	});
};

const acceptButton = (page: Page) => button(ticketDetail(page), ACCEPT);

/** A handed-in review ticket on NOVA, open in `page` with 驗收 on. */
async function reviewOpen(w: FinishWorld, page: Page, title: string) {
	const { id } = await finishHandIn(
		w,
		"nova",
		title,
		"fox96.txt",
		`${title}\n`,
	);
	await openTicket(page, id);
	await waitFor(
		async () => !(await acceptButton(page).isDisabled()),
		"驗收 is on",
	);
	return id;
}

/**
 * Presses 驗收 (busy at once, FOX-84), then waits until the runner has
 * answered and its deploy is running: the ticket says 開始部署 and the
 * script has started `run` times.
 */
async function pressAndDeploying(
	w: FinishWorld,
	page: Page,
	id: number,
	run = 1,
) {
	assertBusy(await clickAndLook(acceptButton(page)), ACCEPT);
	await waitFor(async () => (await deployRuns()) >= run, `deploy run ${run}`);
	await waitFor(
		() =>
			w.tickets.events(id).filter((e) => e.text.includes("deploying")).length >=
			run,
		"the ticket says 開始部署",
	);
	// Well past ticket.accept's reply (it came before the merge).
	await sleep(500);
}

/** Polls until the 驗收 button is shown again and looks busy, or fails with its last look. */
async function busyAgain(page: Page, what: string, ms = 15_000) {
	let last: ButtonLook | undefined;
	await waitFor(
		async () => {
			if ((await acceptButton(page).count()) !== 1) return false;
			last = await lookOf(acceptButton(page));
			return last.busy === "true";
		},
		what,
		ms,
	).catch((e: Error) => {
		throw new Error(`${e.message}; last look: ${JSON.stringify(last)}`);
	});
	assertBusy(last ?? null, ACCEPT);
}

/** A browser test: without Chromium it fails with the install command. */
const btest = (name: string, fn: () => Promise<void>) =>
	test(name, async () => {
		await launchBrowser();
		await fn();
	});

btest(
	"驗收 stays busy after ticket.accept replied started, all through the deploy; once the deploy ends and the ticket is done, no busy button is left [FOX-96 AC1]",
	async () => {
		const w = await blockingWorld();
		await finishRunner(w, "nova");
		const page = await pagePaired(w, "Playwright FOX-96 AC1");
		const id = await reviewOpen(w, page, "AC1 部署中");
		await pressAndDeploying(w, page, id);
		assert.equal(finishTicket(w, id).status, "review", "still deploying");
		assertBusy(await lookOf(acceptButton(page)), ACCEPT);
		await finishHolds(
			async () => (await lookOf(acceptButton(page))).busy === "true",
			"驗收 busy while the deploy runs",
			1500,
		);
		assertBusy(await lookOf(acceptButton(page)), ACCEPT);
		await endDeploy(1, 0);
		await finishDone(w, id);
		await waitFor(
			async () => (await busyButtons(ticketDetail(page)).count()) === 0,
			"no busy button in the detail once done",
		);
		await waitFor(
			async () => (await acceptButton(page).count()) === 0,
			"no 驗收 button on a done ticket",
		);
	},
);

btest(
	"while the deploy runs, a reload and another paired browser show 驗收 busy the moment it is drawn [FOX-96 AC2]",
	async () => {
		const w = await blockingWorld();
		await finishRunner(w, "nova");
		const page = await pagePaired(w, "Playwright FOX-96 AC2");
		const id = await reviewOpen(w, page, "AC2 重新整理");
		await pressAndDeploying(w, page, id);
		// The same page, reloaded.
		await page.reload();
		await page.goto(`/admin#/tickets/FOX-${id}`);
		await acceptButton(page).waitFor();
		const first = await page.evaluate(() => window.foxFirstAccept ?? null);
		assertBusy(first, ACCEPT);
		await busyAgain(page, "busy after the reload");
		// Another browser (fresh profile, paired on its own), straight to the ticket.
		const other = await pagePaired(w, "Playwright FOX-96 AC2 other");
		await other.goto(`/admin#/tickets/FOX-${id}`);
		// A hash change loads nothing: load the ticket's address afresh, so
		// the first-look watcher (an init script) runs on it.
		await other.reload();
		await acceptButton(other).waitFor();
		assertBusy(
			await other.evaluate(() => window.foxFirstAccept ?? null),
			ACCEPT,
		);
		await busyAgain(other, "busy in the other browser");
		await endDeploy(1, 0);
		await finishDone(w, id);
		for (const p of [page, other])
			await waitFor(
				async () => (await busyButtons(ticketDetail(p)).count()) === 0,
				"no busy button once done",
			);
	},
);

btest(
	"the deploy fails (exit 3): busy while it ran, then 驗收 works again, the ticket stays review with a 「驗收失敗：…」 record [FOX-96 AC3]",
	async () => {
		const w = await blockingWorld();
		await finishRunner(w, "nova");
		const page = await pagePaired(w, "Playwright FOX-96 AC3");
		const id = await reviewOpen(w, page, "AC3 部署失敗");
		await pressAndDeploying(w, page, id);
		assertBusy(await lookOf(acceptButton(page)), ACCEPT);
		await endDeploy(1, 3);
		await waitFor(
			() =>
				w.tickets.events(id).some((e) => e.text.startsWith("Accept failed: ")),
			"a 驗收失敗 record",
		);
		assert.equal(finishTicket(w, id).status, "review");
		await waitFor(
			async () =>
				(await acceptButton(page).count()) === 1 &&
				(await lookOf(acceptButton(page))).busy !== "true",
			"驗收 no longer busy",
		);
		const l = await lookOf(acceptButton(page));
		assertNotBusy(l, ACCEPT);
		assert.equal(l.disabled, false, "驗收 can be pressed again");
		assert.equal(l.text, ACCEPT);
		await ticketDetail(page)
			.getByText("Accept failed: ", { exact: false })
			.first()
			.waitFor();
	},
);

btest(
	"the runner process is killed mid-deploy: 驗收 not busy, the runner-offline hint shown; back online 驗收 works, and pressing it again accepts the ticket (busy until done) [FOX-96 AC4]",
	async () => {
		const w = await blockingWorld();
		const proc = await finishRunnerProcess(w, "nova");
		const page = await pagePaired(w, "Playwright FOX-96 AC4");
		const id = await reviewOpen(w, page, "AC4 runner 掛掉");
		await pressAndDeploying(w, page, id);
		assertBusy(await lookOf(acceptButton(page)), ACCEPT);
		proc.kill("SIGKILL");
		await waitFor(
			() => !w.relay.runnerState("nova").online,
			"the hub sees NOVA go",
		);
		await ticketDetail(page).locator(".accept-away").waitFor();
		await waitFor(
			async () => (await lookOf(acceptButton(page))).busy !== "true",
			"驗收 no longer busy with its runner gone",
		);
		assertNotBusy(await lookOf(acceptButton(page)), ACCEPT);
		// Back: a runner without the killed one's 驗收.
		await finishRunner(w, "nova");
		await waitFor(async () => {
			const l = await lookOf(acceptButton(page));
			return l.busy !== "true" && !l.disabled;
		}, "驗收 on again with NOVA back");
		await ticketDetail(page)
			.locator(".accept-away")
			.waitFor({ state: "detached" });
		await pressAndDeploying(w, page, id, 2);
		assertBusy(await lookOf(acceptButton(page)), ACCEPT);
		await endDeploy(2, 0);
		await finishDone(w, id);
		await waitFor(
			async () => (await busyButtons(ticketDetail(page)).count()) === 0,
			"no busy button once done",
		);
	},
);

btest(
	"the hub restarts mid-deploy: once it is back and the runner has dialed in again, 驗收 is busy again until the deploy ends [FOX-96 AC5]",
	async () => {
		const w = await blockingWorld();
		await finishRunner(w, "nova");
		const page = await pagePaired(w, "Playwright FOX-96 AC5");
		const id = await reviewOpen(w, page, "AC5 hub 重啟");
		await pressAndDeploying(w, page, id);
		assertBusy(await lookOf(acceptButton(page)), ACCEPT);
		await finishHubReboot(w, async () => {
			await sleep(500);
		});
		await waitFor(
			() => w.relay.runnerState("nova").online,
			"NOVA dialed the new hub",
			30_000,
		);
		assert.equal(finishTicket(w, id).status, "review", "still deploying");
		await busyAgain(page, "busy again after the hub restart", 30_000);
		await finishHolds(
			async () => (await lookOf(acceptButton(page))).busy === "true",
			"驗收 busy while the deploy runs",
		);
		await endDeploy(1, 0);
		await finishDone(w, id);
		await waitFor(
			async () => (await busyButtons(ticketDetail(page)).count()) === 0,
			"no busy button once done",
		);
	},
);
