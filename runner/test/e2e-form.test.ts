/**
 * FOX-61 end to end: the shared form elements <fox-form> / <fox-field> and
 * every submit-type form moved onto them, in headless Chromium
 * (fixtures/browser.ts). One hub with the ticket store and web build, a
 * NOVA runner with the fake claude (auto-start off), the page paired with
 * it. What each form sends is read where it leaves the page: HTTP requests
 * (`page.on("request")`) and the signed commands on the page's socket
 * (`framesent`), compared with what the forms sent before the move.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	type Repo,
	type SessionHistory,
	type SigningKey,
	signAuthorization,
} from "@fox/shared";
import type { Locator, Page } from "playwright";
import { loadConfig } from "../../hub/src/config.ts";
import type { Relay } from "../../hub/src/relay.ts";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import type { DeviceClient } from "../src/devtools/device.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, OWNER, ownerHeaders, TEAM } from "./fixtures/access.ts";
import {
	type AdminPage,
	buildWeb,
	closeBrowser,
	launchBrowser,
	openAdmin,
	pairInPage,
	runnerDetails,
	webDirs,
} from "./fixtures/browser.ts";
import { connectDevice, startHub, type TestHub } from "./fixtures/hub.ts";
import { msPick } from "./fixtures/multi-select.ts";
import { png } from "./fixtures/png.mjs";
import {
	button,
	ticketNew,
	ticketsTab,
	ticketToast,
} from "./fixtures/tickets-ui.ts";
import { gitRepo, sleep, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);

const runnerHeaders = async () => ({
	"Cf-Access-Jwt-Assertion": await jwt(
		{ common_name: "fox.access" },
		"aud-runner",
	),
});

/** What left the page: an HTTP call to the hub's API, or a signed command. */
interface Sent {
	kind: "http" | "cmd";
	/** `PUT /admin/api/tickets/3`, or the command type. */
	what: string;
	body: unknown;
}

let tmp: string;
let repo: string;
let http: string;
let base: string;
let tickets: TicketStore;
let runnerStore: RunnerStore;
let relay: Relay;
let server: TestHub["server"] | undefined;
let made: TestHub["made"] | undefined;
let runner: Runner | undefined;
let device: DeviceClient | undefined;
let admin: (AdminPage & { refreshHeaders(): Promise<void> }) | undefined;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;
let paths: RunnerPaths;
const sent: Sent[] = [];

/** Starts listening to what `page` sends (HTTP and its socket's commands). */
function capture(page: Page, into: Sent[]) {
	page.on("request", (r) => {
		const url = new URL(r.url());
		if (!url.pathname.startsWith("/admin/api/") || r.method() === "GET") return;
		let body: unknown;
		try {
			body = r.postDataJSON();
		} catch {
			body = r.postData();
		}
		into.push({
			kind: "http",
			what: `${r.method()} ${url.pathname}`,
			body,
		});
	});
	page.on("websocket", (ws) => {
		ws.on("framesent", (f) => {
			if (typeof f.payload !== "string") return;
			try {
				const m = JSON.parse(f.payload) as {
					t?: string;
					env?: { type: string; body: unknown };
				};
				if (m.t === "cmd" && m.env)
					into.push({ kind: "cmd", what: m.env.type, body: m.env.body });
			} catch {}
		});
	});
}

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-form-"));
	repo = await gitRepo(join(tmp, "repo"));
	const repos: Repo[] = [{ name: repo, path: repo }];
	const config = loadConfig({
		OWNER_EMAILS: OWNER,
		ACCESS_TEAM_DOMAIN: TEAM,
		ACCESS_AUD_HUB: "aud-hub",
		ACCESS_AUD_ADMIN: "aud-admin",
		ACCESS_AUD_RUNNER: "aud-runner",
	});
	runnerStore = new RunnerStore(join(tmp, "hub.db"));
	tickets = new TicketStore(join(tmp, "tickets.db"), undefined, repos);
	web = await webDirs();
	const built = buildWeb(web);
	const hub = await startHub({
		config,
		web,
		runners: runnerStore,
		tickets,
		repos,
		log: () => {},
	});
	server = hub.server;
	made = hub.made;
	relay = hub.relay;
	({ http, base } = hub);

	paths = { configDir: join(tmp, "config"), stateDir: join(tmp, "state") };
	await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
	await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
	await writeFile(
		join(paths.stateDir, "settings.json"),
		JSON.stringify({ autoStart: false }),
		{ mode: 0o600 },
	);
	const deviceKey: SigningKey = await generateSigningKey();
	await writeFile(
		join(paths.configDir, "devices.json"),
		JSON.stringify([
			{ kid: deviceKey.kid, pub: deviceKey.pub, name: "cli", pairedAt: "x" },
		]),
		{ mode: 0o600 },
	);
	const runnerKey = await loadOrCreateRunnerKey(paths.configDir);
	runnerStore.add(runnerKey.pub, "NOVA", "nova");
	runner = new Runner({
		paths,
		hubUrl: `${base}/runner/ws`,
		hubHeaders: runnerHeaders,
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: () => {},
		selfCheckIntervalMs: 60_000,
	});
	await runner.start();
	device = await connectDevice(base, deviceKey, runnerKey.pub);
	await built;
	await launchBrowser().catch(() => {});
	try {
		admin = await openAdmin(http, ownerHeaders);
		await pairInPage(admin.page, controlSocket(paths), "Playwright FOX-61");
		capture(admin.page, sent);
		// Again, so the socket the capture listens on is this load's.
		await admin.page.reload();
		await admin.page.locator("nav.tabs").waitFor({ state: "visible" });
	} catch {
		// Each test fails on its own (launchBrowser says why).
	}
});

after(async () => {
	await admin?.context.close();
	await closeBrowser();
	device?.close();
	await runner?.stop();
	made?.close();
	server?.close();
	if (tmp) await rm(tmp, { recursive: true, force: true });
	if (web) await rm(web.distDir, { recursive: true, force: true });
});

/** A browser test: without Chromium it fails with the install command. */
const btest = (name: string, fn: (page: Page) => Promise<void>) =>
	test(name, async () => {
		await launchBrowser();
		assert.ok(admin, "the page paired in before()");
		await admin.refreshHeaders();
		sent.length = 0;
		await fn(admin.page);
		await sleep(100);
		assert.deepEqual(admin.errors, []);
	});

const dev = () => device as DeviceClient;

// ---- the page ----

const tab = (page: Page, name: string) =>
	page.locator("nav.tabs").getByRole("button", { name, exact: true });
const chat = (page: Page) => page.locator("fox-app main > fox-chat");
const chatToast = (page: Page) => chat(page).locator("fox-toast .text");
const pane = (page: Page) => chat(page).locator("section.pane.chat");
const box = (page: Page) => pane(page).locator(".composer textarea");
const menu = (page: Page) => pane(page).locator(".composer .slash-menu");
const runnersTab = (page: Page) => page.locator("fox-app main fox-runners");

async function toTickets(page: Page, id?: number) {
	await page.evaluate(
		(h) => {
			location.hash = h;
		},
		id === undefined ? "#/tickets" : `#/tickets/FOX-${id}`,
	);
	await tab(page, "Tickets").click();
	await ticketsTab(page).locator("fox-ticket-list").waitFor();
}
async function toChat(page: Page, id?: string) {
	await page.evaluate(
		(h) => {
			location.hash = h;
		},
		id === undefined ? "#/chat" : `#/chat/${id}`,
	);
	await chat(page).waitFor();
}

/** The control is drawn with a red frame: its border is the --bad colour, and it says it is invalid. */
async function redBox(frame: Locator): Promise<boolean> {
	return frame.evaluate((e) => {
		const probe = document.createElement("span");
		probe.style.color = "var(--bad)";
		document.body.append(probe);
		const bad = getComputedStyle(probe).color;
		probe.remove();
		return getComputedStyle(e).borderTopColor === bad;
	});
}
/** `l` sits inside a <fox-form>'s native <form>. */
const inFoxForm = (l: Locator) =>
	l.evaluate((e) => !!e.closest("fox-form form"));
/** `l` has the focus in its own root (document, or the shadow root it sits in). */
const focused = (l: Locator) =>
	l.evaluate(
		(e) => (e.getRootNode() as Document | ShadowRoot).activeElement === e,
	);
const sentNow = (what: string) => sent.filter((s) => s.what === what);
const sentCmds = (type: string) =>
	sent.filter((s) => s.kind === "cmd" && s.what === type);

// ---- tickets ----

/** A draft in the test repo. */
const draft = (title: string) =>
	tickets.create(
		{
			title,
			repo,
			story: `身為擁有者，我想要${title}。`,
			acceptance: [`Given ${title}, When 看, Then 有`],
		},
		"user",
	).id;

async function ready(id: number) {
	const t = tickets.get(id);
	assert.ok(t);
	tickets.setStatusByUser(
		id,
		"ready",
		undefined,
		await signAuthorization(await generateSigningKey(), t),
	);
	relay.ticketChanged(id);
}
/** A ticket running in a made-up session, with one pending decision D1. */
async function withDecision(title: string) {
	const id = draft(title);
	await ready(id);
	tickets.sessionOp(id, `s-${id}`, "status", { status: "running" });
	tickets.sessionOp(id, `s-${id}`, "decision", {
		what: "改用 A",
		why: "規格沒說",
	});
	relay.ticketChanged(id);
	return id;
}
async function blocked(title: string) {
	const id = draft(title);
	await ready(id);
	tickets.sessionOp(id, `s-${id}`, "blocker", { where: "w", need: "n" });
	relay.ticketChanged(id);
	return id;
}

const editor = (page: Page) => ticketsTab(page).locator("fox-ticket-form");
const detail = (page: Page) => ticketsTab(page).locator("fox-ticket-detail");

async function openEditor(page: Page, id: number) {
	await toTickets(page, id);
	await button(detail(page), "Edit").click();
	await editor(page).getByLabel("Title").waitFor();
}

describe("the draft editor on <fox-form> (FOX-61)", () => {
	btest(
		"title emptied, 儲存: nothing is sent, the title is framed red and focused, the toast says 標題必填 [FOX-61 AC1]",
		async (page) => {
			const id = draft("AC1 草稿");
			await openEditor(page, id);
			const title = editor(page).getByLabel("Title");
			assert.equal(await inFoxForm(title), true, "the editor is a fox-form");
			await title.fill("");
			await button(editor(page), "Save").click();
			await ticketToast(page)
				.filter({ hasText: "Title is required" })
				.waitFor();
			assert.equal(await redBox(title), true, "red frame");
			assert.equal(await title.getAttribute("aria-invalid"), "true");
			assert.equal(await focused(title), true, "focus on the title");
			// A hint from the hub (another ticket changed) reloads: the reason stays.
			relay.ticketChanged(draft("AC1 旁邊的"));
			await ticketsTab(page)
				.locator("fox-ticket-list")
				.getByText("AC1 旁邊的")
				.waitFor();
			assert.equal(await ticketToast(page).textContent(), "Title is required");
			await sleep(300);
			assert.deepEqual(sentNow(`PUT /admin/api/tickets/${id}`), []);
			assert.equal(tickets.get(id)?.title, "AC1 草稿");
			// Leaving the editor takes its problem off the toast.
			await toTickets(page);
			await ticketToast(page).waitFor({ state: "hidden" });
		},
	);

	btest(
		"after AC1, typing a title takes the red frame away; 儲存 then saves [FOX-61 AC2]",
		async (page) => {
			const id = draft("AC2 草稿");
			await openEditor(page, id);
			const title = editor(page).getByLabel("Title");
			await title.fill("");
			await button(editor(page), "Save").click();
			await ticketToast(page)
				.filter({ hasText: "Title is required" })
				.waitFor();
			assert.equal(await redBox(title), true);
			// Another tab and back: frame and toast go together (a fresh form).
			await tab(page, "Chat").click();
			await tab(page, "Tickets").click();
			await title.waitFor();
			assert.equal(
				await redBox(title),
				false,
				"no frame after the tab round trip",
			);
			assert.equal(await ticketToast(page).isVisible(), false);
			await button(editor(page), "Save").click();
			await ticketToast(page)
				.filter({ hasText: "Title is required" })
				.waitFor();
			assert.equal(await redBox(title), true, "checked again");
			await title.pressSequentially("新標題");
			assert.equal(await redBox(title), false, "frame gone once valid");
			await ticketToast(page).waitFor({ state: "hidden" });
			assert.notEqual(await title.getAttribute("aria-invalid"), "true");
			await button(editor(page), "Save").click();
			await waitFor(() => tickets.get(id)?.title === "新標題", "saved");
			assert.equal(sentNow(`PUT /admin/api/tickets/${id}`).length, 1);
		},
	);
});

describe("＋ 新工單 on <fox-form> (FOX-61)", () => {
	btest(
		"text typed, Ctrl+Enter twice in the textarea: one planner start, 開始討論 disabled while it is out [FOX-61 AC3]",
		async (page) => {
			await toTickets(page);
			await button(ticketsTab(page), "+ New ticket").click();
			const text = ticketNew(page).getByLabel("What do you want to build?");
			assert.equal(await inFoxForm(text), true);
			await text.fill("AC3 想做的事");
			// Both key presses and the button check in one task: the hub's
			// answer cannot have come back in between.
			const disabled = await text.evaluate((t) => {
				for (const metaKey of [false, true])
					t.dispatchEvent(
						new KeyboardEvent("keydown", {
							key: "Enter",
							ctrlKey: !metaKey,
							metaKey,
							bubbles: true,
							cancelable: true,
						}),
					);
				const go = [...document.querySelectorAll("fox-ticket-new button")].find(
					(b) => b.textContent === "Start planning",
				) as HTMLButtonElement;
				return go.disabled;
			});
			assert.equal(disabled, true, "開始討論 disabled while waiting");
			await chat(page).waitFor();
			await sleep(500);
			const creates = sentCmds("session.create");
			assert.equal(creates.length, 1, JSON.stringify(creates));
			assert.deepEqual(creates[0].body, {
				cwd: repo,
				prompt: "AC3 想做的事",
				planner: true,
				runner: "nova",
				// FOX-177: a new chat names the runner's first agent with Chat on.
				agent: "claude",
			});
		},
	);
});

describe("新對話 on <fox-form> (FOX-61)", () => {
	btest(
		"the runner refuses the start: 開始 works again, the form keeps what was typed, the toast says why [FOX-61 AC4]",
		async (page) => {
			await toChat(page);
			await button(chat(page), "+ New chat").click();
			const form = chat(page).locator("section.pane.new");
			const prompt = form.getByLabel("Prompt");
			assert.equal(await inFoxForm(prompt), true);
			await form.getByLabel("Mode").selectOption("worktree");
			const base = form.getByPlaceholder(
				"Base branch (empty = current branch)",
			);
			await base.fill("no-such-branch");
			await prompt.fill("AC4 第一句\n第二行");
			await button(form, "Start").click();
			await chatToast(page).waitFor();
			const go = button(form, "Start");
			await waitFor(async () => !(await go.isDisabled()), "開始 works again");
			assert.equal(await prompt.inputValue(), "AC4 第一句\n第二行");
			assert.equal(await base.inputValue(), "no-such-branch");
			assert.equal(await form.getByLabel("Mode").inputValue(), "worktree");
			assert.ok(((await chatToast(page).textContent()) ?? "").length > 0);
			assert.deepEqual(sentCmds("session.create").at(-1)?.body, {
				cwd: repo,
				prompt: "AC4 第一句\n第二行",
				worktree: { base: "no-such-branch" },
				runner: "nova",
				agent: "claude",
			});
			await form.getByLabel("Mode").selectOption("plain");
		},
	);
});

describe("<fox-multi-select> as a form control (FOX-61)", () => {
	/** A fox-form with a fox-multi-select named tags, inside fox-tickets (its toast). */
	async function testForm(page: Page, required: boolean) {
		await toTickets(page);
		await page.evaluate((req) => {
			document.querySelector("#fox61-test")?.remove();
			const ms = document.createElement("fox-multi-select");
			ms.setAttribute("name", "tags");
			if (req) ms.setAttribute("required", "");
			(ms as unknown as { options: unknown }).options = [
				{ value: "a", label: "甲" },
				{ value: "b", label: "乙" },
				{ value: "c", label: "丙" },
			];
			const field = document.createElement("fox-field");
			field.setAttribute("label", "Tag");
			if (req) field.setAttribute("required", "");
			field.append(ms);
			const go = document.createElement("button");
			go.type = "submit";
			go.textContent = "送出測試";
			const form = document.createElement("fox-form");
			form.id = "fox61-test";
			form.append(field, go);
			const w = window as unknown as { fox61: unknown[] };
			w.fox61 = [];
			(form as unknown as { submit: (d: FormData) => void }).submit = (d) => {
				w.fox61.push(d.getAll("tags"));
			};
			document.querySelector("fox-app main > fox-tickets")?.append(form);
		}, required);
		return page.locator("#fox61-test");
	}
	const submitted = (page: Page) =>
		page.evaluate(() => (window as unknown as { fox61: string[][] }).fox61);

	btest(
		"two options picked in a fox-multi-select named tags: the submitted FormData has both, in option order [FOX-61 AC5]",
		async (page) => {
			const f = await testForm(page, false);
			const ms = f.locator("fox-multi-select");
			// Its field's label text focuses the box, as a native control's would.
			await f.locator("fox-field > label").click({ position: { x: 4, y: 6 } });
			assert.equal(await focused(ms.getByRole("combobox")), true);
			await msPick(ms, "丙", "甲");
			await ms.getByRole("combobox").press("Escape");
			await button(f, "送出測試").click();
			await waitFor(async () => (await submitted(page)).length === 1, "sent");
			assert.deepEqual(await submitted(page), [["a", "c"]]);
			await f.evaluate((e) => e.remove());
		},
	);

	btest(
		"a required fox-multi-select with nothing picked: not submitted, framed red, the toast says it is required [FOX-61 AC6]",
		async (page) => {
			const f = await testForm(page, true);
			await button(f, "送出測試").click();
			await ticketToast(page).filter({ hasText: "Tag is required" }).waitFor();
			const ms = f.locator("fox-multi-select");
			assert.equal(await redBox(ms.locator(".ms-box")), true);
			assert.deepEqual(await submitted(page), []);
			// Picking one takes the frame away and lets it through.
			await msPick(ms, "乙");
			assert.equal(await redBox(ms.locator(".ms-box")), false);
			await ms.getByRole("combobox").press("Escape");
			await button(f, "送出測試").click();
			await waitFor(async () => (await submitted(page)).length === 1, "sent");
			assert.deepEqual(await submitted(page), [["b"]]);
			await f.evaluate((e) => e.remove());
		},
	);
});

describe("同時執行上限 on <fox-form> (FOX-61)", () => {
	btest(
		"NOVA's box at 9, 儲存: nothing is sent, that box is framed red, the toast gives the range [FOX-61 AC7]",
		async (page) => {
			await tab(page, "Runners").click();
			const limits = runnersTab(page).locator(
				'article.runner-card[data-runner="nova"]',
			);
			const nova = limits.locator("input[name=limit]");
			// The box is in the card's Details dialog (FOX-165).
			await runnerDetails(limits);
			assert.equal(await inFoxForm(nova), true);
			await nova.fill("9");
			await button(limits, "Save").click();
			const toast = runnersTab(page)
				.locator("fox-toast .text")
				.filter({ hasText: "from 1 to 5" });
			await toast.waitFor();
			assert.equal(await redBox(nova), true);
			// A {t:"runners"} hint reloads the tab: the range stays said.
			relay.setLimits({ nova: 3, rho: 1 });
			await sleep(500);
			assert.equal(await toast.isVisible(), true);
			// Only NOVA is paired here: one card, one box (FOX-105).
			assert.equal(
				await runnersTab(page).locator("input[name=limit]").count(),
				1,
			);
			await sleep(300);
			assert.deepEqual(sentNow("PUT /admin/api/runners/limits"), []);
			// Only NOVA is paired: the store lists its limit only (FOX-106).
			assert.deepEqual(runnerStore.limits(), { nova: 3 });
			// Fixed: the frame and the range line go.
			await nova.fill("3");
			assert.equal(await redBox(nova), false);
			await toast.waitFor({ state: "hidden" });
			await page.keyboard.press("Escape");
		},
	);
});

describe("ticket detail rows on <fox-form> (FOX-61)", () => {
	btest(
		"a decision's 推翻 note left empty, 推翻: nothing is sent, the note is framed red and focused, the toast says it is required [FOX-61 AC8]",
		async (page) => {
			const id = await withDecision("AC8 推翻");
			await toTickets(page, id);
			const note = detail(page).getByPlaceholder(
				"What instead (needed to override)",
			);
			await note.waitFor();
			assert.equal(await inFoxForm(note), true);
			await button(detail(page), "Override").click();
			await ticketToast(page).filter({ hasText: "to override" }).waitFor();
			assert.equal(await redBox(note), true);
			assert.equal(await focused(note), true);
			await sleep(300);
			assert.equal(
				sent.filter((s) => s.what.includes("/decisions/")).length,
				0,
			);
			assert.equal(tickets.get(id)?.decisions[0].review, "pending");
		},
	);
});

// ---- chat ----

const history = async (sessionId: string) =>
	(
		await dev().request<SessionHistory, "session.history">("session.history", {
			sessionId,
			fromSeq: 0,
		})
	).events.map((e) => e.event as Record<string, unknown>);
const results = async (id: string) =>
	(await history(id)).filter((e) => e.type === "result");
async function session(prompt: string, wait = true) {
	const { sessionId } = await dev().request<
		{ sessionId: string },
		"session.create"
	>("session.create", { cwd: repo, prompt });
	if (wait)
		await waitFor(
			async () => (await results(sessionId)).length > 0,
			"first result",
		);
	return sessionId;
}
async function openSession(page: Page, id: string) {
	await toChat(page, id);
	await pane(page).waitFor();
	await box(page).waitFor();
}

describe("question cards on <fox-form> (FOX-61)", () => {
	btest(
		"a question with no pick and no 其他, 送出: nothing is sent, that question is framed red, the toast says 還沒回答：<question> [FOX-61 AC9]",
		async (page) => {
			const id = await session("ASK", false);
			await waitFor(
				async () =>
					(await history(id)).some((e) => e.type === "control_request"),
				"asked",
			);
			await openSession(page, id);
			const card = pane(page).locator("fox-ask-card");
			await card.locator("fieldset").waitFor();
			assert.equal(await inFoxForm(card.locator("fieldset")), true);
			await button(card, "Send").click();
			await chatToast(page)
				.filter({ hasText: "Not answered yet: Which color?" })
				.waitFor();
			assert.equal(await redBox(card.locator("fieldset")), true);
			await sleep(300);
			assert.deepEqual(sentCmds("session.answer"), []);
			// A pick takes the frame away; 送出 then answers.
			await card.locator('input[value="Blue"]').check();
			assert.equal(await redBox(card.locator("fieldset")), false);
			await button(card, "Send").click();
			await card.getByText("Claude asks · Answered").waitFor();
		},
	);
});

describe("the chat box on <fox-form> (FOX-61)", () => {
	const tiny = png(0);
	async function attach(page: Page) {
		await pane(page)
			.locator('.composer fox-attach input[type="file"]')
			.setInputFiles({
				name: "shot.png",
				mimeType: "image/png",
				buffer: tiny,
			});
		await pane(page).locator(".composer fox-attach img.thumb").waitFor();
	}

	btest(
		"text and one image, Ctrl+Enter: sent once with that text and image as before; the box empties and is back to its height [FOX-61 AC10]",
		async (page) => {
			const id = await session("AC10 起點");
			await openSession(page, id);
			const t = box(page);
			assert.equal(await inFoxForm(t), true);
			assert.equal(
				await t.evaluate((e) => getComputedStyle(e).fieldSizing),
				"content",
				"grows by CSS",
			);
			const height = () => t.evaluate((e) => e.getBoundingClientRect().height);
			const one = await height();
			await t.click();
			await page.keyboard.type("第一行");
			await page.keyboard.press("Enter");
			await page.keyboard.type("第二行\n第三行");
			assert.ok((await height()) > one * 2, "grew with three lines");
			await attach(page);
			await page.keyboard.press("ControlOrMeta+Enter");
			await waitFor(async () => (await t.inputValue()) === "", "box emptied");
			await sleep(300);
			const sends = sentCmds("session.send");
			assert.equal(sends.length, 1, JSON.stringify(sends.map((s) => s.what)));
			const { uuid, images, ...body } = sends[0].body as {
				uuid: string;
				images: { mediaType: string; data: string }[];
			};
			assert.match(uuid, /^[0-9a-f-]{36}$/);
			assert.deepEqual(body, {
				sessionId: id,
				text: "第一行\n第二行\n第三行",
			});
			// FOX-159: the page sends the image re-encoded as WebP.
			assert.equal(images.length, 1, "one image");
			assert.equal(images[0].mediaType, "image/webp");
			assert.match(images[0].data, /^UklGR/, "a RIFF (WebP) file");
			assert.ok(Math.abs((await height()) - one) < 1, "back to one line");
			assert.equal(
				await pane(page).locator(".composer fox-attach img.thumb").count(),
				0,
			);
		},
	);

	btest(
		"slash menu open: Enter and Ctrl+Enter complete the command and send nothing [FOX-61 AC11]",
		async (page) => {
			const id = await session("AC11 起點");
			await openSession(page, id);
			const t = box(page);
			for (const key of ["Enter", "ControlOrMeta+Enter", "Meta+Enter"]) {
				await t.fill("");
				await t.click();
				await page.keyboard.type("/com");
				await menu(page).waitFor({ state: "visible" });
				await page.keyboard.press(key);
				assert.equal(await t.inputValue(), "/compact ", key);
				assert.equal(await menu(page).isVisible(), false, key);
			}
			await sleep(300);
			assert.deepEqual(sentCmds("session.send"), []);
			await t.fill("");
		},
	);

	btest(
		"a / message with an image, Ctrl+Enter: nothing is sent and the toast says why, as before [FOX-61 AC10]",
		async (page) => {
			const id = await session("AC10 斜線配圖");
			await openSession(page, id);
			await attach(page);
			await box(page).fill("/compact now");
			await box(page).press("End");
			await page.keyboard.press("Escape");
			await page.keyboard.press("ControlOrMeta+Enter");
			await chatToast(page)
				.filter({ hasText: "A slash command cannot carry images" })
				.waitFor();
			await sleep(300);
			assert.deepEqual(sentCmds("session.send"), []);
			assert.equal(await box(page).inputValue(), "/compact now");
		},
	);
});

// ---- AC12: every migrated form sends what it sent before ----

describe("every migrated form sends what it did before (FOX-61)", () => {
	const last = (what: string) =>
		waitFor(() => sentNow(what).at(-1), `${what} sent`);

	btest(
		"編輯草稿: PUT with the same spec as before [FOX-61 AC12]",
		async (page) => {
			const dep = draft("AC12 前提");
			const id = draft("AC12 編輯");
			await openEditor(page, id);
			const f = editor(page);
			assert.equal(await inFoxForm(f.getByLabel("Title")), true);
			await f.getByLabel("Title").fill("新標題");
			await f.getByLabel("Weight").selectOption("heavy");
			await f.getByLabel("Priority").selectOption("high");
			await f.getByLabel("Depends on").fill(`FOX-${dep}`);
			await f.getByLabel("Story").fill("第一行\n第二行");
			await f.getByLabel("Acceptance criteria").fill("Given A\nGiven B");
			await button(f, "Save").click();
			const s = await last(`PUT /admin/api/tickets/${id}`);
			assert.deepEqual(s.body, {
				title: "新標題",
				repo,
				story: "第一行\n第二行",
				acceptance: ["Given A", "Given B"],
				weight: "heavy",
				// FOX-104: the draft's kind, always sent.
				kind: "feature",
				priority: "high",
				dependsOn: [`FOX-${dep}`],
				// FOX-97: the draft's images, always the whole list ([] clears).
				images: [],
			});
		},
	);

	btest(
		"新工單 (button): the same planner session.create as before [FOX-61 AC12]",
		async (page) => {
			await toTickets(page);
			await button(ticketsTab(page), "+ New ticket").click();
			const text = ticketNew(page).getByLabel("What do you want to build?");
			assert.equal(await inFoxForm(text), true);
			await text.fill("  AC12 第一行\n第二行  ");
			await button(ticketNew(page), "Start planning").click();
			const s = await last("session.create");
			assert.deepEqual(s.body, {
				cwd: repo,
				prompt: "AC12 第一行\n第二行",
				planner: true,
				runner: "nova",
				agent: "claude",
			});
			await chat(page).waitFor();
		},
	);

	btest(
		"新對話: the same session.create as before [FOX-61 AC12]",
		async (page) => {
			await toChat(page);
			await button(chat(page), "+ New chat").click();
			const form = chat(page).locator("section.pane.new");
			assert.equal(await inFoxForm(form.getByLabel("Prompt")), true);
			await form.getByLabel("Mode").selectOption("plain");
			await form.getByLabel("Prompt").fill("  AC12 新對話\n第二行 ");
			await button(form, "Start plain chat").click();
			const s = await last("session.create");
			assert.deepEqual(s.body, {
				cwd: repo,
				prompt: "AC12 新對話\n第二行",
				runner: "nova",
				agent: "claude",
			});
			await pane(page).waitFor();
		},
	);

	btest("配對: the same pair.request as before [FOX-61 AC12]", async () => {
		const other = await openAdmin(http, ownerHeaders);
		const mine: Sent[] = [];
		capture(other.page, mine);
		try {
			await other.page.reload();
			const card = other.page.locator("fox-pair");
			const name = card.getByLabel("Device name");
			await name.waitFor();
			assert.equal(await inFoxForm(name), true);
			await name.fill("  AC12 裝置 ");
			await button(card, "Pair").click();
			const s = await waitFor(
				() => mine.find((x) => x.what === "pair.request"),
				"pair.request",
			);
			const body = s.body as { pub: string; name: string };
			assert.deepEqual(Object.keys(body).sort(), ["name", "pub"]);
			assert.equal(body.name, "AC12 裝置");
		} finally {
			await other.context.close();
		}
	});

	btest(
		"runner 核准: the same approve body as before [FOX-61 AC12]",
		async (page) => {
			const otherPaths = {
				configDir: join(tmp, "config2"),
				stateDir: join(tmp, "state2"),
			};
			await mkdir(otherPaths.configDir, { recursive: true, mode: 0o700 });
			const pendingRunner = new Runner({
				paths: otherPaths,
				hubUrl: `${base}/runner/ws`,
				hubHeaders: runnerHeaders,
				claude: { bin: process.execPath, prefixArgs: [FAKE] },
				log: () => {},
				selfCheckIntervalMs: 60_000,
			});
			// Answered here, so the runner never takes a slot.
			await page.route("**/admin/api/runners/*/approve", (r) =>
				r.fulfill({ status: 200, json: { ok: true } }),
			);
			try {
				await pendingRunner.start();
				await tab(page, "Runners").click();
				const row = runnersTab(page).locator("li.runner.pending");
				await row.waitFor();
				const name = row.getByLabel("Name");
				assert.equal(await inFoxForm(name), true);
				// FOX-106: no role; the name alone.
				await name.fill("  AC12 Rho ");
				await button(row, "Approve").click();
				const s = await waitFor(
					() => sent.find((x) => /\/approve$/.test(x.what)),
					"approve",
				);
				assert.match(s.what, /^POST \/admin\/api\/runners\/[^/]+\/approve$/);
				assert.deepEqual(s.body, { name: "AC12 Rho" });
			} finally {
				await page.unroute("**/admin/api/runners/*/approve");
				await pendingRunner.stop();
			}
		},
	);

	btest("同時執行上限: the same PUT as before [FOX-61 AC12]", async (page) => {
		await tab(page, "Runners").click();
		const limits = runnersTab(page).locator(
			'article.runner-card[data-runner="nova"]',
		);
		const nova = limits.locator("input[name=limit]");
		await runnerDetails(limits);
		assert.equal(await inFoxForm(nova), true);
		await nova.fill("2");
		await button(limits, "Save").click();
		const s = await last("PUT /admin/api/runners/limits");
		// FOX-106: the card's own runner only.
		assert.deepEqual(s.body, { limits: { nova: 2 } });
		await waitFor(() => runnerStore.limits().nova === 2, "stored");
		relay.setLimits({ nova: 3, rho: 1 });
		await page.keyboard.press("Escape");
	});

	btest(
		"解除卡點: the same status move as before, the answer signed in [FOX-61 AC12]",
		async (page) => {
			const id = await blocked("AC12 卡點");
			await toTickets(page, id);
			const answer = detail(page).getByPlaceholder(
				"Your answer to the blocker (optional)",
			);
			await answer.waitFor();
			assert.equal(await inFoxForm(answer), true);
			await answer.fill("  用 B  ");
			await button(detail(page), "Unblock").click();
			const s = await last(`POST /admin/api/tickets/${id}/status`);
			const body = s.body as {
				to: string;
				authorization: { type: string; body: unknown };
			};
			const t = tickets.get(id);
			assert.ok(t);
			const want = await signAuthorization(await generateSigningKey(), t, {
				prompt: "用 B",
			});
			assert.deepEqual(Object.keys(body).sort(), ["authorization", "to"]);
			assert.equal(body.to, "ready");
			assert.deepEqual(body.authorization.body, want.body);
		},
	);

	btest(
		"開工: the same ticket session.create as before [FOX-61 AC12]",
		async (page) => {
			const id = draft("AC12 開工");
			await ready(id);
			await toTickets(page, id);
			const extra = detail(page).getByPlaceholder(
				"Extra instructions (optional)",
			);
			await extra.waitFor();
			assert.equal(await inFoxForm(extra), true);
			await extra.fill("  先看 README ");
			await button(detail(page), "Start").click();
			const s = await last("session.create");
			// FOX-59, FOX-178: the runner and agent it starts on are signed in too.
			assert.deepEqual(s.body, {
				cwd: repo,
				prompt: "先看 README",
				ticket: id,
				runner: "nova",
				agent: "claude",
			});
		},
	);

	btest(
		"開工 with 補充指示 blank: 「Start.」 as before [FOX-61 AC12]",
		async (page) => {
			const id = draft("AC12 開工空白");
			await ready(id);
			await toTickets(page, id);
			await button(detail(page), "Start").click();
			const s = await last("session.create");
			assert.deepEqual(s.body, {
				cwd: repo,
				prompt: "Start.",
				ticket: id,
				runner: "nova",
				agent: "claude",
			});
		},
	);

	btest(
		"前提工單: the same depends POST as before [FOX-61 AC12]",
		async (page) => {
			const dep = draft("AC12 前提 A");
			const id = draft("AC12 前提編輯");
			await toTickets(page, id);
			const input = detail(page).getByLabel("Depends on");
			await input.waitFor();
			assert.equal(await inFoxForm(input), true);
			await input.fill(`FOX-${dep}, #${dep}`);
			await button(detail(page), "Update").click();
			const s = await last(`POST /admin/api/tickets/${id}/depends`);
			assert.deepEqual(s.body, { dependsOn: [`FOX-${dep}`, `#${dep}`] });
		},
	);

	btest(
		"推翻: the same decision POST as before, the note signed in [FOX-61 AC12]",
		async (page) => {
			const id = await withDecision("AC12 推翻");
			await toTickets(page, id);
			const note = detail(page).getByPlaceholder(
				"What instead (needed to override)",
			);
			await note.waitFor();
			assert.equal(await inFoxForm(note), true);
			await note.fill("  改用 B ");
			await button(detail(page), "Override").click();
			const s = await last(`POST /admin/api/tickets/${id}/decisions/D1`);
			const body = s.body as {
				review: string;
				note: string;
				authorization: { body: unknown };
			};
			const t = tickets.get(id);
			assert.ok(t);
			const want = await signAuthorization(await generateSigningKey(), t, {
				notes: { D1: "改用 B" },
			});
			assert.deepEqual(Object.keys(body).sort(), [
				"authorization",
				"note",
				"review",
			]);
			assert.equal(body.review, "overruled");
			assert.equal(body.note, "改用 B");
			assert.deepEqual(body.authorization.body, want.body);
		},
	);

	btest(
		"提問卡: the same session.answer as before, a pick plus 其他 [FOX-61 AC12]",
		async (page) => {
			const id = await session("ASK", false);
			await waitFor(
				async () =>
					(await history(id)).some((e) => e.type === "control_request"),
				"asked",
			);
			const requestId = (
				(await history(id)).find((e) => e.type === "control_request") as {
					request_id: string;
				}
			).request_id;
			await openSession(page, id);
			const card = pane(page).locator("fox-ask-card");
			await card.locator("fieldset").waitFor();
			assert.equal(await inFoxForm(card.locator("fieldset")), true);
			await card.getByPlaceholder("Other (write your own)").fill("  紫色 ");
			await button(card, "Send").click();
			const s = await last("session.answer");
			assert.deepEqual(s.body, {
				sessionId: id,
				requestId,
				decision: "allow",
				answers: { "Which color?": "紫色" },
			});
		},
	);

	btest(
		"聊天輸入框 (送出 button): the same session.send as before [FOX-61 AC12]",
		async (page) => {
			const id = await session("AC12 聊天");
			await openSession(page, id);
			assert.equal(await inFoxForm(box(page)), true);
			await box(page).fill("  一句話\n兩行  ");
			await button(pane(page), "Send").click();
			const s = await last("session.send");
			const { uuid, ...body } = s.body as { uuid: string };
			assert.match(uuid, /^[0-9a-f-]{36}$/);
			assert.deepEqual(body, { sessionId: id, text: "一句話\n兩行" });
			await waitFor(async () => (await box(page).inputValue()) === "", "sent");
		},
	);
});
