/**
 * FOX-149: which repos each runner handles. The owner unticks a repo on a
 * runner's card in the Runner tab; the hub keeps only the off pairs in
 * hub.db (next to FOX-121's caps) and enforces them: the scheduler passes
 * the runner over for that repo's tickets, a manual start or reassign of
 * one to it is refused naming both, its reassign button leaves it out
 * for that repo, and a new chat's Auto prefers a runner that handles it
 * (FOX-167: chats may still go to it). Every
 * repo is on for every runner by default (a hub.db from before, a repo
 * added later). `win-app` stands for the spec's Windows-only repo.
 *
 * World: fixtures/repo-runners.ts (NOVA and Rho, repos fox and
 * win-app). Shapes this file assumes (FOX-149 leaves them open):
 * - the card's `div.runner-repos`, one checkbox per repo named after it,
 *   saved with the dialog's Save (`rrRepoBox`, FOX-303);
 * - `GET /admin/api/runners` → `repoOff: {<runner>: [<repo>…]}`;
 *   `PUT /admin/api/runners/:id/settings {repos: {<repo>: bool}}` (`rrRepoOff`, `rrSetRepos`);
 * - a refusal's text names the runner (`Rho`) and the repo (`win-app`).
 */

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { after, afterEach, before, describe, test } from "node:test";
import type { RunnerId } from "@fox/shared";
import type { Page } from "playwright";
import { closeBrowser, runnerDetails } from "./fixtures/browser.ts";
import type { FinishWorld } from "./fixtures/finish-world.ts";
import {
	autoStart,
	blockAndAnswer,
	reassignTo,
	runningOn,
	sessionDirs,
	sessionInitLine,
} from "./fixtures/reassign.ts";
import {
	type RrWorld,
	rrCard,
	rrDevice,
	rrDeviceKey,
	rrPage,
	rrPath,
	rrReady,
	rrReboot,
	rrRepoBox,
	rrRepoOff,
	rrRunner,
	rrSetRepos,
	rrSetup,
	rrStop,
	rrTab,
	rrTeardown,
	rrTicket,
	rrWorld,
} from "./fixtures/repo-runners.ts";
import { button, openTicket, ticketDetail } from "./fixtures/tickets-ui.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

const WIN = "win-app";

before(async () => {
	await rrSetup("fox-e2e-runner-repos-", { web: true });
});
afterEach(rrTeardown);
after(async () => {
	await closeBrowser();
});

/** The reassign fixtures need only the parts both worlds share. */
const fw = (w: RrWorld) => w as unknown as FinishWorld;

/** `f` stays true for `ms`. */
async function stays(
	f: () => boolean | Promise<boolean>,
	what: string,
	ms = 1500,
) {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(50))
		assert.ok(await f(), what);
}

/** Which of `repos` runner `id`'s card has ticked. */
async function ticked(page: Page, id: RunnerId, repos: string[]) {
	const out: Record<string, boolean> = {};
	for (const r of repos) {
		const box = rrRepoBox(page, id, r);
		await box.waitFor({ state: "attached", timeout: 10_000 });
		out[r] = await box.isChecked();
	}
	return out;
}

const chatTab = (page: Page) => page.locator("fox-app main > fox-chat");
const optionValues = (sel: ReturnType<Page["locator"]>) =>
	sel
		.locator("option")
		.evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));

describe("which repos each runner handles (FOX-149)", () => {
	test("the owner unticks win-app on the Rho's card: the hub keeps it; after a reload and a hub restart the Rho handles only fox and NOVA every repo [FOX-149 AC1]", async () => {
		const w = await rrWorld();
		await rrRunner(w, "nova");
		await rrRunner(w, "rho");
		const a = await rrPage(w);
		const { page } = a;
		await rrTab(page, "Runners");
		const all = ["fox", WIN];
		assert.deepEqual(await ticked(page, "rho", all), {
			fox: true,
			[WIN]: true,
		});
		assert.deepEqual(await ticked(page, "nova", all), {
			fox: true,
			[WIN]: true,
		});
		await runnerDetails(rrCard(page, "rho"));
		await rrRepoBox(page, "rho", WIN).uncheck();
		await button(rrCard(page, "rho"), "Save").click();
		await waitFor(
			async () => (await rrRepoOff(w)).rho?.join() === WIN,
			"the hub keeps Rho without win-app",
		);
		assert.deepEqual((await rrRepoOff(w)).nova ?? [], [], "NOVA untouched");
		const expectAll = async () => {
			await rrTab(page, "Runners");
			assert.deepEqual(await ticked(page, "rho", all), {
				fox: true,
				[WIN]: false,
			});
			assert.deepEqual(await ticked(page, "nova", all), {
				fox: true,
				[WIN]: true,
			});
		};
		await page.reload();
		await expectAll();
		await rrReboot(w);
		await a.refreshHeaders();
		await waitFor(
			() => w.relay.runnerState("rho").online === true,
			"Rho back after the hub restart",
		);
		await page.reload();
		await expectAll();
		assert.deepEqual((await rrRepoOff(w)).rho, [WIN]);
	});

	test("a hub.db from before FOX-149 (caps stored, no repo setting): every repo is ticked on every card [FOX-149 AC1]", async () => {
		const w = await rrWorld({
			oldDb: (db) => {
				const d = new DatabaseSync(db);
				try {
					d.exec(`CREATE TABLE runner_caps (
						id TEXT NOT NULL,
						cap TEXT NOT NULL,
						enabled INTEGER NOT NULL,
						PRIMARY KEY (id, cap)
					);
					INSERT INTO runner_caps VALUES ('rho', 'chat', 0);`);
				} finally {
					d.close();
				}
			},
		});
		await rrRunner(w, "nova");
		await rrRunner(w, "rho");
		const off = await rrRepoOff(w);
		assert.deepEqual(off.nova ?? [], []);
		assert.deepEqual(off.rho ?? [], []);
		const { page } = await rrPage(w);
		await rrTab(page, "Runners");
		for (const id of ["nova", "rho"] as const)
			assert.deepEqual(await ticked(page, id, ["fox", WIN]), {
				fox: true,
				[WIN]: true,
			});
	});

	test("Rho without win-app and first in the order: a ready win-app ticket waits while only the Rho is online (a fox ticket starts on the Rho meanwhile) and starts on NOVA once NOVA is up [FOX-149 AC2]", async () => {
		const w = await rrWorld({ order: ["rho", "nova"] });
		assert.deepEqual(await rrSetRepos(w, "rho", { [WIN]: false }), [WIN]);
		w.relay.setLimits({ nova: 2, rho: 2 });
		await rrRunner(w, "rho");
		const win = await rrReady(w, "FOX-149 AC2 win-app", WIN);
		await stays(
			() => rrTicket(w, win).status === "ready" && !rrTicket(w, win).ranOn,
			"the win-app ticket stays ready, not on the Rho",
		);
		const hub = await rrReady(w, "FOX-149 AC2 fox", "fox");
		await runningOn(fw(w), hub, "rho");
		assert.equal(rrTicket(w, win).status, "ready", "win-app still waits");
		await rrRunner(w, "nova");
		await runningOn(fw(w), win, "nova");
	});

	test("Rho without win-app: a manual start of a win-app ticket on the Rho and a reassign of one to the Rho are refused naming Rho and win-app; the reassign menu offers no Rho [FOX-149 AC3]", async () => {
		const w = await rrWorld();
		assert.deepEqual(await rrSetRepos(w, "rho", { [WIN]: false }), [WIN]);
		await rrRunner(w, "nova");
		await rrRunner(w, "rho");
		const d = await rrDevice(w);
		await waitFor(
			() => d.runner("rho")?.online && d.isOnline("nova"),
			"device sees both",
		);
		for (const r of ["nova", "rho"] as const)
			await autoStart(fw(w), d, r, false);
		// Manual start on the Rho, as the ticket detail's Start sends it.
		const fresh = await rrReady(w, "FOX-149 AC3 start", WIN);
		const start = await d.command(
			"session.create",
			{
				cwd: rrPath(WIN),
				prompt: "Start.",
				ticket: fresh,
				runner: "rho",
			},
			undefined,
			"rho",
		);
		assert.equal(start.ok, false, "a manual start on the Rho is refused");
		assert.match(start.error ?? "", /Rho/, start.error ?? "");
		assert.match(start.error ?? "", /win-app/, start.error ?? "");
		assert.equal(rrTicket(w, fresh).status, "ready");
		assert.deepEqual(await sessionDirs(fw(w), "rho"), [], "nothing on the Rho");

		// A win-app ticket that ran on NOVA, NOVA offline: reassign to the Rho.
		const ran = await rrReady(w, "FOX-149 AC3 reassign", WIN);
		const sid = `nova-old-${ran}`;
		w.tickets.start(ran, sid, "nova");
		await blockAndAnswer(fw(w), rrDeviceKey(), ran, sid);
		const { page } = await rrPage(w);
		await rrStop(w, "nova");
		const res = await reassignTo(fw(w), rrDeviceKey(), ran, "rho");
		assert.notEqual(res.status, 200, "reassign to the Rho refused");
		assert.match(res.error ?? "", /Rho/, res.error ?? "");
		assert.match(res.error ?? "", /win-app/, res.error ?? "");
		assert.equal(rrTicket(w, ran).ranOn, "nova", "still NOVA's");

		await openTicket(page, ran);
		await button(ticketDetail(page), "Start").waitFor({ timeout: 10_000 });
		await stays(
			async () =>
				(await button(ticketDetail(page), "Reassign to Rho").count()) === 0,
			"no Reassign to Rho in the menu",
		);
	});

	test("Rho without win-app, order Rho → NOVA: New chat in win-app still offers the Rho (FOX-167), Auto opens it on NOVA [FOX-149 AC4]", async () => {
		const w = await rrWorld({ order: ["rho", "nova"] });
		assert.deepEqual(await rrSetRepos(w, "rho", { [WIN]: false }), [WIN]);
		await rrRunner(w, "nova");
		await rrRunner(w, "rho");
		const { page } = await rrPage(w);
		await rrTab(page, "Chat");
		await chatTab(page).getByRole("button", { name: "+ New chat" }).click();
		const form = chatTab(page).locator("section.pane.new");
		await form.getByRole("heading", { name: "New chat" }).waitFor();
		const sel = form.locator("select[name=runner]");
		await form.getByLabel("Directory").selectOption(WIN);
		await waitFor(
			async () => {
				const v = await optionValues(sel);
				return v.includes("nova") && v.includes("rho");
			},
			`NOVA and the Rho offered for win-app: ${JSON.stringify(await optionValues(sel))}`,
		);
		assert.ok((await optionValues(sel)).includes(""), "Auto listed");
		await sel.selectOption("");
		await form.getByLabel("Prompt").fill("FOX-149 Auto in win-app");
		await button(form, "Start plain chat").click();
		await waitFor(
			async () => (await sessionDirs(fw(w), "nova")).length === 1,
			"the new chat on NOVA",
		);
		assert.deepEqual(await sessionDirs(fw(w), "rho"), [], "nothing on the Rho");
		// Its claude up before the teardown stops NOVA (one spawned during
		// the stop outlives it and keeps this file from ending).
		const [sid] = await sessionDirs(fw(w), "nova");
		await sessionInitLine(fw(w), "nova", sid);
	});

	test("Rho already without win-app: the owner adds other-repo in the Repos tab; every card has other-repo ticked and the Rho's win-app stays unticked [FOX-149 AC7]", async () => {
		const w = await rrWorld();
		assert.deepEqual(await rrSetRepos(w, "rho", { [WIN]: false }), [WIN]);
		await rrRunner(w, "nova");
		await rrRunner(w, "rho");
		const { page } = await rrPage(w);
		const main = page.locator("fox-app main");
		await rrTab(page, "Repos");
		await main.getByRole("button", { name: "Add repo" }).click();
		await main.getByLabel("Name", { exact: true }).fill("other-repo");
		await main.getByLabel("Git URL", { exact: true }).fill(w.ups.fox);
		await main.getByRole("button", { name: "Add", exact: true }).click();
		await main.locator('[data-repo="other-repo"]').waitFor();
		await rrTab(page, "Runners");
		await rrCard(page, "rho").waitFor();
		const all = ["fox", WIN, "other-repo"];
		assert.deepEqual(await ticked(page, "nova", all), {
			fox: true,
			[WIN]: true,
			"other-repo": true,
		});
		assert.deepEqual(await ticked(page, "rho", all), {
			fox: true,
			[WIN]: false,
			"other-repo": true,
		});
		assert.deepEqual((await rrRepoOff(w)).rho, [WIN]);
	});
});
