/**
 * FOX-121 end to end: what each runner takes, set in the Runner tab
 * (its agent's Tickets and Chat in the ability matrix, FOX-224) and kept in hub.db next to the
 * order and the limits. A runner without Tickets is passed over by the
 * scheduler for a ticket that ran nowhere (a ticket that ran on it still
 * waits for it); a runner without Chat gets no new chat (the New chat
 * Runner select leaves it out, Auto skips it, the hub refuses one sent to
 * it).
 *
 * The NOVA and Rho world (runner ids `nova` and `rho`, decision D1) is
 * fixtures/finish-world.ts.
 */

import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import type { RunnerId } from "@fox/shared";
import type { Page } from "playwright";
import { controlSocket } from "../src/paths.ts";
import { ownerHeaders } from "./fixtures/access.ts";
import {
	type AdminPage,
	closeBrowser,
	openAdmin,
	pairInPage,
} from "./fixtures/browser.ts";
import {
	type FinishWorld,
	finishDevice,
	finishReady,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { ranOnReady, runningOn, sessionDirs } from "./fixtures/reassign.ts";
import { button } from "./fixtures/tickets-ui.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

/** A runner's capabilities (FOX-121). */
interface Caps {
	tickets: boolean;
	chat: boolean;
	/** FOX-122. */
	"test-unit": boolean;
	"test-e2e": boolean;
}
const ALL_ON: Caps = {
	tickets: true,
	chat: true,
	"test-unit": true,
	"test-e2e": true,
};

let pages: AdminPage[] = [];
let stopUpgrade: (() => Promise<void>) | undefined;

/** An owner call to /admin/api on `http` (write calls carry X-Fox). */
async function adminApi<T = unknown>(
	http: string,
	method: string,
	path: string,
	body?: unknown,
): Promise<{ status: number; json: T & { error?: string } }> {
	const res = await fetch(`${http}/admin/api${path}`, {
		method,
		headers: {
			...(await ownerHeaders()),
			...(method !== "GET" && {
				"X-Fox": "1",
				"Content-Type": "application/json",
			}),
		},
		...(body !== undefined && { body: JSON.stringify(body) }),
	});
	const text = await res.text();
	let json: T & { error?: string };
	try {
		json = JSON.parse(text);
	} catch {
		json = { error: text } as T & { error?: string };
	}
	return { status: res.status, json };
}

/** The owner sets runner `id`'s capabilities through the admin API. */
async function setCapsApi(w: FinishWorld, id: RunnerId, caps: Partial<Caps>) {
	const r = await adminApi<{ caps: Caps }>(
		w.http,
		"PUT",
		`/runners/${id}/caps`,
		{ caps },
	);
	assert.equal(
		r.status,
		200,
		`PUT /admin/api/runners/${id}/caps: ${r.json.error ?? JSON.stringify(r.json)}`,
	);
	return r.json.caps;
}

/** `f` stays true for `ms` (the scheduler ticks every 100ms). */
async function keeps(
	f: () => boolean | Promise<boolean>,
	what: string,
	ms = 1500,
) {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(20))
		assert.ok(await f(), what);
}

const toTab = (page: Page, name: string) =>
	page.locator("nav.tabs").getByRole("button", { name, exact: true }).click();
const chatTab = (page: Page) => page.locator("fox-app main > fox-chat");

/** A page on `http` paired with the runner whose control socket is `socket` (id `nova`). */
async function novaPage(http: string, socket: string) {
	const a = await openAdmin(http, ownerHeaders);
	pages.push(a);
	await pairInPage(a.page, socket, "Playwright", "nova");
	await a.page.locator("nav.tabs").waitFor({ state: "visible" });
	return a;
}

before(() => finishSetup("fox-e2e-runner-caps-", { web: true }));
afterEach(async () => {
	for (const a of pages) await a.context.close().catch(() => {});
	pages = [];
	await stopUpgrade?.();
	stopUpgrade = undefined;
	await finishTeardown();
});
after(() => closeBrowser());

describe("each runner's capabilities: tickets and chat (FOX-121)", () => {
	test("Rho's Tickets off, NOVA full: a ready ticket without ranOn is not started on the Rho, waits for NOVA and starts there once NOVA has room [FOX-121 AC1]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		w.relay.setLimits({ nova: 1, rho: 1 });
		assert.deepEqual(await setCapsApi(w, "rho", { tickets: false }), {
			...ALL_ON,
			tickets: false,
		});
		await finishRunner(w, "nova");
		await finishRunner(w, "rho");
		const first = await finishReady(w, "NOVA 滿載");
		await runningOn(w, first, "nova");
		const second = await finishReady(w, "等 NOVA");
		await keeps(() => {
			const t = finishTicket(w, second);
			return t.status === "ready" && t.ranOn === undefined;
		}, "the second ticket waits (not started on the Rho)");
		assert.deepEqual(await sessionDirs(w, "rho"), [], "nothing ran on the Rho");
		// NOVA gets room: the waiting ticket goes there.
		w.relay.setLimits({ nova: 2, rho: 1 });
		await runningOn(w, second, "nova");
		assert.deepEqual(
			await sessionDirs(w, "rho"),
			[],
			"still nothing on the Rho",
		);
	});

	test("Rho's Tickets off, a ready ticket that ran on the Rho: it waits for the Rho while NOVA is idle (not handed to NOVA), and starts on the Rho once it is back [FOX-121 AC2]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		w.relay.setLimits({ nova: 1, rho: 1 });
		await setCapsApi(w, "rho", { tickets: false });
		await finishRunner(w, "nova");
		const d = await finishDevice(w);
		const { id } = await ranOnReady(w, d.key, "rho", "Rho 跑過的工單");
		await keeps(() => {
			const t = finishTicket(w, id);
			return t.status === "ready" && t.ranOn === "rho";
		}, "waits for the Rho, not NOVA");
		assert.deepEqual(await sessionDirs(w, "nova"), [], "nothing on NOVA");
		// Tickets off does not stop a ticket that ran on the Rho.
		await finishRunner(w, "rho");
		await runningOn(w, id, "rho");
	});

	test("Rho's Chat off, order Rho → NOVA: New chat's Runner select has no Rho, Auto opens the chat on NOVA, and a new chat sent to the Rho is refused [FOX-121 AC3]", async () => {
		const w = await finishWorld({ order: ["rho", "nova"] });
		assert.deepEqual(await setCapsApi(w, "rho", { chat: false }), {
			...ALL_ON,
			chat: false,
		});
		await finishRunner(w, "nova");
		await finishRunner(w, "rho");
		// The hub refuses a new chat sent to the Rho.
		const d = await finishDevice(w);
		await waitFor(() => d.runner("rho")?.online, "device sees the Rho");
		const direct = await d.command(
			"session.create",
			{ cwd: w.clones.rho, prompt: "FOX-121 straight to the Rho" },
			undefined,
			"rho",
		);
		assert.equal(direct.ok, false, "a new chat sent to the Rho is refused");
		assert.match(direct.error ?? "", /does not take new chats/);
		assert.deepEqual(await sessionDirs(w, "rho"), [], "nothing on the Rho");

		const { page } = await novaPage(w.http, controlSocket(w.paths.nova));
		await toTab(page, "Chat");
		await chatTab(page).getByRole("button", { name: "+ New chat" }).click();
		const form = chatTab(page).locator("section.pane.new");
		await form.getByRole("heading", { name: "New chat" }).waitFor();
		const sel = form.locator("select[name=runner]");
		await sel.locator('option[value="nova"]').waitFor({ state: "attached" });
		const opts = await sel
			.locator("option")
			.evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));
		assert.ok(opts.includes(""), `Auto listed: ${JSON.stringify(opts)}`);
		assert.ok(opts.includes("nova"), `NOVA listed: ${JSON.stringify(opts)}`);
		assert.ok(!opts.includes("rho"), `no Rho: ${JSON.stringify(opts)}`);
		await sel.selectOption("");
		await form.getByLabel("Prompt").fill("FOX-121 Auto");
		await button(form, "Start plain chat").click();
		await waitFor(
			async () => (await sessionDirs(w, "nova")).length === 1,
			"the new chat on NOVA",
		);
		assert.deepEqual(await sessionDirs(w, "rho"), [], "nothing on the Rho");
	});
});
