/**
 * FOX-84 end to end in headless Chromium: while a button's request is out,
 * more clicks send nothing (the draft editor's 儲存, the ticket detail's
 * 驗收 and 改派), a refused 儲存 keeps what was typed, and 核准 and
 * 信任新的 Rho 金鑰 do what they say. One FOX-68 world for the file
 * (fixtures/finish-world.ts: a hub with a NOVA and a Rho runner, auto-start
 * off), the page paired with NOVA. The request a button sends is held open
 * where it leaves the page (fixtures/busy.ts): HTTP through page.route,
 * signed commands through a proxy on the page's /admin/ws.
 */
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { RunnerId } from "@fox/shared";
import type { Page } from "playwright";
import type { DeviceClient } from "../src/devtools/device.ts";
import { controlSocket } from "../src/paths.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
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
	busyButtons,
	clickAndLook,
	holdHttp,
	holdSocket,
	lookHelpers,
	lookOf,
	type SocketHold,
} from "./fixtures/busy.ts";
import {
	type FinishWorld,
	finishDevice,
	finishHandIn,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { autoStart, ranOnReady, stopRunner } from "./fixtures/reassign.ts";
import {
	button,
	openTicket,
	ticketDetail,
	ticketForm,
	ticketsTab,
	ticketToast,
} from "./fixtures/tickets-ui.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

let w: FinishWorld | undefined;
let d: DeviceClient | undefined;
let admin: (AdminPage & { refreshHeaders(): Promise<void> }) | undefined;
let sock: SocketHold | undefined;

before(async () => {
	await finishSetup("fox-e2e-busy-", { web: true });
	w = await finishWorld();
	await finishRunner(w, "nova");
	await finishRunner(w, "rho");
	d = await finishDevice(w);
	await autoStart(w, d, "nova", false);
	await autoStart(w, d, "rho", false);
	await launchBrowser().catch(() => {});
	try {
		admin = await openAdmin(w.http, ownerHeaders);
		await pairInPage(
			admin.page,
			controlSocket(w.paths.nova),
			"Playwright FOX-84",
		);
		await lookHelpers(admin.page);
		sock = await holdSocket(admin.page);
		// Again, so the page's socket goes through the proxy.
		await admin.page.reload();
		await admin.page.locator("nav.tabs").waitFor({ state: "visible" });
	} catch {
		// Each test fails on its own (launchBrowser says why).
	}
});

after(async () => {
	await admin?.context.close();
	await closeBrowser();
	await finishTeardown();
});

/** A browser test: without Chromium it fails with the install command. */
const btest = (name: string, fn: (page: Page) => Promise<void>) =>
	test(name, async () => {
		await launchBrowser();
		assert.ok(admin && sock, "the page paired in before()");
		await admin.refreshHeaders();
		try {
			await fn(admin.page);
		} finally {
			sock.release();
		}
		await sleep(100);
		// A refusal the test made up shows as a failed load; nothing else may.
		assert.deepEqual(
			admin.errors.filter((e) => !/status of 409/.test(e)),
			[],
		);
		admin.errors.length = 0;
	});

const world = () => w as FinishWorld;
const dev = () => d as DeviceClient;
const socket = () => sock as SocketHold;
const tab = (page: Page, name: string) =>
	page.locator("nav.tabs").getByRole("button", { name, exact: true });

describe("the draft editor's 儲存 (FOX-84)", () => {
	btest(
		"the draft editor's 儲存: busy while the PUT is out; refused, the button comes back, the toast says why and the typed title stays; then saved [FOX-84 AC3]",
		async (page) => {
			const t = world().tickets.create(
				{
					title: "AC3 草稿",
					repo: "fox",
					story: "身為擁有者，我想要 AC3。",
					acceptance: ["Given AC3, When 看, Then 有"],
				},
				"user",
			);
			await openTicket(page, t.id);
			await button(ticketDetail(page), "Edit").click();
			const title = ticketForm(page).getByLabel("Title");
			await title.waitFor();
			await title.fill("AC3 改過的標題");
			const put = await holdHttp(page, "PUT", new RegExp(`/tickets/${t.id}$`));
			try {
				const save = button(ticketForm(page), "Save");
				assertBusy(await clickAndLook(save), "Save");
				await waitFor(() => put.seen.length === 1, "the PUT went out");
				assertBusy(await lookOf(save), "Save");
				await put.release({ status: 409, error: "AC3 hub 拒絕" });
				await ticketToast(page).filter({ hasText: "AC3 hub 拒絕" }).waitFor();
				await waitFor(
					async () => (await lookOf(save)).busy !== "true",
					"儲存 no longer busy",
				);
				const l = await lookOf(save);
				assertNotBusy(l, "Save");
				assert.equal(l.disabled, false, "儲存 works again");
				assert.equal(await title.inputValue(), "AC3 改過的標題");
				// Again, let through: saved, the editor redrawn without a busy button.
				assertBusy(await clickAndLook(save), "Save");
				await waitFor(() => put.seen.length === 2, "the second PUT went out");
				await put.release();
				await waitFor(
					() => world().tickets.get(t.id)?.title === "AC3 改過的標題",
					"saved",
				);
				await waitFor(
					async () => (await busyButtons(ticketsTab(page)).count()) === 0,
					"no busy button left",
				);
			} finally {
				await put.stop();
			}
		},
	);

	btest(
		"clicks and Ctrl+Enter again while the draft editor's 儲存 is out: the hub gets one PUT [FOX-84 AC4]",
		async (page) => {
			const t = world().tickets.create(
				{
					title: "AC4 草稿",
					repo: "fox",
					story: "身為擁有者，我想要 AC4。",
					acceptance: ["Given AC4, When 看, Then 有"],
				},
				"user",
			);
			await openTicket(page, t.id);
			await button(ticketDetail(page), "Edit").click();
			const title = ticketForm(page).getByLabel("Title");
			await title.waitFor();
			await title.fill("AC4 連點");
			const put = await holdHttp(page, "PUT", new RegExp(`/tickets/${t.id}$`));
			try {
				const save = button(ticketForm(page), "Save");
				const look = await save.evaluate((b) => {
					for (let i = 0; i < 3; i++) (b as HTMLButtonElement).click();
					return (window.foxLook as NonNullable<typeof window.foxLook>)(b);
				});
				await title.evaluate((t) => {
					for (let i = 0; i < 2; i++)
						t.dispatchEvent(
							new KeyboardEvent("keydown", {
								key: "Enter",
								ctrlKey: true,
								bubbles: true,
								cancelable: true,
							}),
						);
				});
				await sleep(500);
				assert.equal(put.seen.length, 1, put.seen.join(", "));
				await put.release();
				await waitFor(
					() => world().tickets.get(t.id)?.title === "AC4 連點",
					"saved",
				);
				await sleep(500);
				assert.equal(put.seen.length, 1, "still one PUT");
				assertBusy(look, "Save");
			} finally {
				await put.stop();
			}
		},
	);
});

// ---- the ticket detail: 驗收 and 改派 ----

const reassignButton = (page: Page, to: RunnerId) =>
	button(ticketDetail(page), `Reassign to ${to === "nova" ? "NOVA" : "Rho"}`);

/** A ready ticket that ran on the Rho, with the Rho offline: 改派到 NOVA is on. */
async function onOfflineRho(page: Page, title: string) {
	if (world().live.rho) await stopRunner(world(), "rho");
	const { id } = await ranOnReady(world(), dev().key, "rho", title);
	await openTicket(page, id);
	const b = reassignButton(page, "nova");
	await waitFor(
		async () => (await b.count()) === 1 && !(await b.isDisabled()),
		"改派到 NOVA is on",
	);
	return id;
}

describe("the ticket detail's 驗收 and 改派 (FOX-84)", () => {
	btest(
		"clicks on 改派到 NOVA while its POST is out: the hub gets one reassign [FOX-84 AC4]",
		async (page) => {
			const id = await onOfflineRho(page, "AC4 改派連點");
			const post = await holdHttp(
				page,
				"POST",
				new RegExp(`/tickets/${id}/reassign$`),
			);
			try {
				const look = await reassignButton(page, "nova").evaluate((b) => {
					for (let i = 0; i < 3; i++) (b as HTMLButtonElement).click();
					return (window.foxLook as NonNullable<typeof window.foxLook>)(b);
				});
				await sleep(500);
				assert.equal(post.seen.length, 1, post.seen.join(", "));
				await post.release();
				await waitFor(
					() => finishTicket(world(), id).ranOn === "nova",
					"reassigned",
				);
				await sleep(300);
				assert.equal(post.seen.length, 1, "still one POST");
				assertBusy(look, "Reassign to NOVA");
			} finally {
				await post.stop();
				await finishRunner(world(), "rho");
			}
		},
	);

	btest(
		"clicks on 驗收 while ticket.accept is out: the runner gets one [FOX-84 AC4]",
		async (page) => {
			const sock = socket();
			const { id } = await finishHandIn(
				world(),
				"nova",
				"AC4 驗收連點",
				"ac4.txt",
				"ac4\n",
			);
			await openTicket(page, id);
			const go = button(ticketDetail(page), "Accept (merge + deploy)");
			await waitFor(async () => !(await go.isDisabled()), "驗收 is on");
			sock.hold("ticket.accept");
			const before = sock.count("ticket.accept");
			const look = await go.evaluate((b) => {
				for (let i = 0; i < 3; i++) (b as HTMLButtonElement).click();
				return (window.foxLook as NonNullable<typeof window.foxLook>)(b);
			});
			await sleep(500);
			assert.equal(sock.count("ticket.accept") - before, 1);
			sock.release("ticket.accept");
			await waitFor(
				() => finishTicket(world(), id).status !== "review",
				"the runner took the 驗收",
			);
			assert.equal(sock.count("ticket.accept") - before, 1, "still one");
			assertBusy(look, "Accept (merge + deploy)");
		},
	);
});

// ---- the Runner tab and the Rho key ----

const runnersTab = (page: Page) => page.locator("fox-app main fox-runners");
const rhoPaired = (page: Page) =>
	runnersTab(page).locator('article.runner-card[data-runner="rho"]');
const pendingRow = (page: Page) =>
	runnersTab(page).locator("li.runner.pending");
const rhoPub = async () =>
	(await loadOrCreateRunnerKey(world().paths.rho.configDir)).pub;

/** The Rho's key approved again after a revoke (its runner back from pending). */
async function reapproveRho() {
	const pub = await rhoPub();
	await waitFor(() => {
		if (world().runners.get(pub)) return true;
		try {
			world().relay.approve(pub, "Rho");
			return true;
		} catch {
			return false;
		}
	}, "the Rho approved again");
	await waitFor(() => world().relay.runnerState("rho").online, "Rho online");
}

describe("the Runner tab and the Rho key (FOX-84)", () => {
	btest(
		"核准 a pending runner: busy while the POST is out, then the list is redrawn (it is paired) [FOX-84 AC6]",
		async (page) => {
			if (!world().live.rho) await finishRunner(world(), "rho");
			const pub = await rhoPub();
			world().relay.revoke(pub);
			await tab(page, "Runners").click();
			await pendingRow(page).waitFor({ timeout: 20_000 });
			const post = await holdHttp(page, "POST", /\/approve$/);
			try {
				const ok = button(pendingRow(page), "Approve");
				assertBusy(await clickAndLook(ok), "Approve");
				await waitFor(() => post.seen.length === 1, "the POST went out");
				await sleep(300);
				assertBusy(await lookOf(ok), "Approve");
				await post.release();
				await rhoPaired(page).waitFor();
				assert.equal(await pendingRow(page).count(), 0);
				assert.equal(await busyButtons(runnersTab(page)).count(), 0);
			} finally {
				await post.stop();
				await reapproveRho();
			}
		},
	);

	btest(
		"信任新的 Rho 金鑰 after the Rho's key changed: busy at once on the click, then the warning and the button are gone [FOX-84 AC6]",
		async (page) => {
			const wd = world();
			// A new Rho key, approved behind the page's back: the page pinned the old one.
			const old = await rhoPub();
			await stopRunner(wd, "rho");
			wd.runners.remove(old);
			await rm(join(wd.paths.rho.configDir, "runner-key.json"));
			const fresh = await loadOrCreateRunnerKey(wd.paths.rho.configDir);
			wd.runners.add(fresh.pub, "Rho", "rho");
			await finishRunner(wd, "rho");
			const trust = page
				.locator("fox-runner-status")
				.getByRole("button", { name: "Trust new key" });
			await trust.waitFor({ timeout: 20_000 });
			await page.evaluate(() => {
				window.confirm = () => true;
			});
			assertBusy(await clickAndLook(trust), "Trust new key");
			await trust.waitFor({ state: "detached" });
			assert.equal(
				await page
					.locator("fox-runner-status")
					.getByText("The key of Rho differs from the one remembered")
					.count(),
				0,
			);
		},
	);
});
