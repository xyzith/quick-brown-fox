/**
 * FOX-84 end to end in headless Chromium: buttons that send a request show
 * they are busy (aria-busy + disabled + a CSS spinner on ::after, their
 * text kept) from the click until the answer; <fox-form> marks the submit
 * button that sent it; the ticket detail's 驗收 / 改派, the Runner tab's
 * 核准 / 撤銷 and 信任新的 Rho 金鑰 do it too. One FOX-68 world for the file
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
import type { Locator, Page } from "playwright";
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
	runnerDetails,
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
	reloadTickets,
	ticketDetail,
	ticketForm,
	ticketNew,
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

// ---- a test <fox-form> in the 工單 tab ----

interface TestFormOptions {
	/** Submit buttons, in order; the first is the default one. */
	buttons: { text: string; disabled?: boolean }[];
	/** A textarea named text (default) or a one-line input. */
	box?: "textarea" | "input";
}

/**
 * A <fox-form id="fox84-test"> inside <fox-tickets> whose submit returns a
 * promise the test settles (`settle`); `window.fox84.calls` counts submits.
 */
async function testForm(page: Page, o: TestFormOptions): Promise<Locator> {
	await reloadTickets(page);
	await page.evaluate((o) => {
		document.querySelector("#fox84-test")?.remove();
		const box = document.createElement(o.box ?? "textarea");
		box.setAttribute("name", "text");
		const field = document.createElement("fox-field");
		field.setAttribute("label", "Text");
		field.append(box);
		const form = document.createElement("fox-form");
		form.id = "fox84-test";
		form.append(field);
		for (const b of o.buttons) {
			const go = document.createElement("button");
			go.type = "submit";
			go.textContent = b.text;
			go.disabled = b.disabled === true;
			form.append(go);
		}
		const w = window as unknown as {
			fox84: { calls: number; settle?: (ok: boolean) => void };
		};
		w.fox84 = { calls: 0 };
		(form as unknown as { submit: () => Promise<void> }).submit = () => {
			w.fox84.calls++;
			return new Promise<void>((res, rej) => {
				w.fox84.settle = (ok) => (ok ? res() : rej(new Error("test refused")));
			});
		};
		document.querySelector("fox-app main > fox-tickets")?.append(form);
	}, o);
	const f = page.locator("#fox84-test");
	await f.waitFor();
	return f;
}
const settle = (page: Page, ok: boolean) =>
	page.evaluate((ok) => {
		const w = window as unknown as {
			fox84: { settle?: (ok: boolean) => void };
		};
		w.fox84.settle?.(ok);
	}, ok);
const submits = (page: Page) =>
	page.evaluate(
		() => (window as unknown as { fox84: { calls: number } }).fox84.calls,
	);

describe("<fox-form> marks the submit button that sent it (FOX-84)", () => {
	btest(
		"a pending submit: the clicked submit button is aria-busy, disabled and spinning at once, its text kept; the other submit button is disabled, not busy [FOX-84 AC1]",
		async (page) => {
			const f = await testForm(page, {
				buttons: [{ text: "Send A" }, { text: "Send B" }],
			});
			await f.locator("textarea").fill("AC1 text");
			const b = button(f, "Send B");
			assertBusy(await clickAndLook(b), "Send B");
			const a = await lookOf(button(f, "Send A"));
			assert.equal(a.disabled, true, "Send A disabled while it is out");
			assertNotBusy(a, "Send A");
			// Still so while the submit is out.
			await sleep(300);
			assertBusy(await lookOf(b), "Send B");
			assert.equal(await submits(page), 1);
			await settle(page, true);
			await f.evaluate((e) => e.remove());
		},
	);

	btest(
		"Ctrl+Enter in the text box with the submit pending: the default (first) submit button shows busy, the other does not [FOX-84 AC2]",
		async (page) => {
			const f = await testForm(page, {
				buttons: [{ text: "Go" }, { text: "Other" }],
			});
			const box = f.locator("textarea");
			await box.fill("AC2 text");
			await box.focus();
			const [go, other] = await box.evaluate((t) => {
				t.dispatchEvent(
					new KeyboardEvent("keydown", {
						key: "Enter",
						ctrlKey: true,
						bubbles: true,
						cancelable: true,
					}),
				);
				const bs = [...document.querySelectorAll("#fox84-test button")];
				const look = window.foxLook as NonNullable<typeof window.foxLook>;
				return bs.map((b) => look(b));
			});
			assertBusy(go, "Go");
			assert.equal(other.disabled, true);
			assertNotBusy(other, "Other");
			await settle(page, true);
			// ⌘+Enter the same way.
			await box.evaluate((t) =>
				t.dispatchEvent(
					new KeyboardEvent("keydown", {
						key: "Enter",
						metaKey: true,
						bubbles: true,
						cancelable: true,
					}),
				),
			);
			assertBusy(await lookOf(button(f, "Go")), "Go");
			await settle(page, true);
			await f.evaluate((e) => e.remove());
		},
	);

	btest(
		"＋ 新工單: Ctrl+Enter in its text box while the planner start is out shows 開始討論 busy [FOX-84 AC2]",
		async (page) => {
			const sock = socket();
			await reloadTickets(page);
			await button(ticketsTab(page), "+ New ticket").click();
			const text = ticketNew(page).getByLabel("What do you want to build?");
			await text.fill("AC2 想做的事");
			sock.hold("session.create");
			const look = await text.evaluate((t) => {
				t.dispatchEvent(
					new KeyboardEvent("keydown", {
						key: "Enter",
						ctrlKey: true,
						bubbles: true,
						cancelable: true,
					}),
				);
				const go = [...document.querySelectorAll("fox-ticket-new button")].find(
					(b) => b.textContent === "Start planning",
				);
				return go
					? (window.foxLook as NonNullable<typeof window.foxLook>)(go)
					: null;
			});
			assertBusy(look, "Start planning");
			await sleep(300);
			assertBusy(
				await lookOf(button(ticketNew(page), "Start planning")),
				"Start planning",
			);
			sock.release("session.create");
			// The planner starts and the page goes to its chat.
			await page.locator("fox-app main > fox-chat").waitFor();
		},
	);

	btest(
		"the submit settles (success, then failure): aria-busy goes, each submit button back to its disabled state from before, what was typed stays [FOX-84 AC3]",
		async (page) => {
			const f = await testForm(page, {
				buttons: [{ text: "Go" }, { text: "Off", disabled: true }],
				box: "input",
			});
			const box = f.locator("input");
			await box.fill("AC3 typed");
			for (const ok of [true, false]) {
				assertBusy(await clickAndLook(button(f, "Go")), "Go");
				assert.equal((await lookOf(button(f, "Off"))).disabled, true);
				await settle(page, ok);
				await waitFor(
					async () => (await lookOf(button(f, "Go"))).busy !== "true",
					`Go no longer busy (${ok ? "success" : "failure"})`,
				);
				const go = await lookOf(button(f, "Go"));
				assertNotBusy(go, "Go");
				assert.equal(go.disabled, false, "Go works again");
				const off = await lookOf(button(f, "Off"));
				assert.equal(off.disabled, true, "Off stays off as before");
				assertNotBusy(off, "Off");
				assert.equal(await box.inputValue(), "AC3 typed", "the input stays");
			}
			await f.evaluate((e) => e.remove());
		},
	);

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
		"驗收 on a handed-in ticket: busy from the click until the runner answers, then the detail is redrawn for the new state [FOX-84 AC5]",
		async (page) => {
			const sock = socket();
			const { id } = await finishHandIn(
				world(),
				"nova",
				"AC5 驗收",
				"ac5.txt",
				"ac5\n",
			);
			await openTicket(page, id);
			const go = button(ticketDetail(page), "Accept (merge + deploy)");
			await waitFor(async () => !(await go.isDisabled()), "驗收 is on");
			sock.hold("ticket.accept");
			assertBusy(await clickAndLook(go), "Accept (merge + deploy)");
			await sleep(500);
			assertBusy(await lookOf(go), "Accept (merge + deploy)");
			assert.equal(sock.count("ticket.accept"), 1);
			sock.release("ticket.accept");
			await waitFor(
				() => finishTicket(world(), id).status !== "review",
				"the runner took the 驗收",
			);
			await waitFor(
				async () => (await busyButtons(ticketDetail(page)).count()) === 0,
				"no busy button in the detail",
			);
			await waitFor(
				async () => (await go.count()) === 0,
				"redrawn: no 驗收 button once it left review",
			);
		},
	);

	btest(
		"改派到 NOVA: busy until the hub answers, then redrawn (the ticket on NOVA, no busy button) [FOX-84 AC5]",
		async (page) => {
			const id = await onOfflineRho(page, "AC5 改派");
			const post = await holdHttp(
				page,
				"POST",
				new RegExp(`/tickets/${id}/reassign$`),
			);
			try {
				const b = reassignButton(page, "nova");
				assertBusy(await clickAndLook(b), "Reassign to NOVA");
				await waitFor(() => post.seen.length === 1, "the POST went out");
				await sleep(300);
				assertBusy(await lookOf(b), "Reassign to NOVA");
				await post.release();
				await waitFor(
					() => finishTicket(world(), id).ranOn === "nova",
					"reassigned to NOVA",
				);
				await waitFor(
					async () => (await busyButtons(ticketDetail(page)).count()) === 0,
					"no busy button in the detail",
				);
				await waitFor(
					async () => (await reassignButton(page, "nova").count()) === 0,
					"redrawn: no 改派到 NOVA on a ticket now on NOVA",
				);
			} finally {
				await post.stop();
				await finishRunner(world(), "rho");
			}
		},
	);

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
		"撤銷 on the Rho: busy while the DELETE is out, then the list is redrawn (the Rho no longer paired) [FOX-84 AC6]",
		async (page) => {
			if (!world().live.rho) await finishRunner(world(), "rho");
			await tab(page, "Runners").click();
			await rhoPaired(page).waitFor();
			const del = await holdHttp(
				page,
				"DELETE",
				/\/admin\/api\/runners\/[^/]+$/,
			);
			try {
				// Two steps since FOX-91: 撤銷, then its confirm Revoke; in the
				// card's Details dialog since FOX-165.
				await runnerDetails(rhoPaired(page));
				await button(rhoPaired(page), "Revoke").click();
				const revoke = button(rhoPaired(page), "Confirm revoke");
				assertBusy(await clickAndLook(revoke), "Confirm revoke");
				await waitFor(() => del.seen.length === 1, "the DELETE went out");
				await sleep(300);
				assertBusy(await lookOf(revoke), "Confirm revoke");
				await del.release();
				await rhoPaired(page).waitFor({ state: "detached" });
				assert.equal(await busyButtons(runnersTab(page)).count(), 0);
			} finally {
				await del.stop();
				await reapproveRho();
			}
		},
	);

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
