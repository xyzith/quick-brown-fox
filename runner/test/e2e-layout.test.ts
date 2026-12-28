/**
 * FOX-48 end to end: page layout in headless Chromium. Repo selects
 * never push past their box, scrollbars are hidden and take no room, the
 * ticket detail / draft editor and the chat's items fill the right column,
 * the user's messages are full-width rows with a 「>」 prompt, and a 390px
 * screen never scrolls sideways. One hub (ticket store and web build), a
 * NOVA runner with the fake claude (auto-start off), the page paired with it
 * and a DeviceClient to set sessions up.
 */

import assert from "node:assert/strict";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	type Repo,
	type SessionHistory,
	type SigningKey,
} from "@fox/shared";
import type { Locator, Page } from "playwright";
import { loadConfig } from "../../hub/src/config.ts";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import type { DeviceClient } from "../src/devtools/device.ts";
import { controlSocket } from "../src/paths.ts";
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
	webDirs,
} from "./fixtures/browser.ts";
import { connectDevice, startHub, type TestHub } from "./fixtures/hub.ts";
import {
	button,
	ticketDetail as detail,
	openTicket,
	reloadTickets,
	ticketForm,
	ticketList,
	ticketNew,
	ticketsTab,
} from "./fixtures/tickets-ui.ts";
import { gitRepo, sleep, waitFor, withSync } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);

let tmp: string;
/** A repo off the web page's list, under a long path. */
let longRepo: string;
let tickets: TicketStore;
let server: TestHub["server"] | undefined;
let made: TestHub["made"] | undefined;
let runner: Runner | undefined;
let device: DeviceClient | undefined;
let admin: AdminPage | undefined;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-layout-"));
	longRepo = await gitRepo(
		join(
			tmp,
			"a-very-long-directory-name-that-goes-on-and-on",
			"another-quite-long-directory-name-for-the-repo-select",
			"repo-with-a-long-name-too",
		),
	);
	// On purpose the hub's list (what the page offers) differs from the
	// store's: longRepo is off the page's list (shown as its full path) yet
	// has tickets, like a repo dropped from the list. The listed repo has a
	// long name, so the 新工單 / 新對話 selects hold a long option too.
	const repos: Repo[] = [
		{
			name: `a-listed-repo-with-a-long-name-${"x".repeat(120)}`,
			path: withSync(gitRepo(join(tmp, "listed"))),
		},
	];
	const config = loadConfig({
		OWNER_EMAILS: OWNER,
		ACCESS_TEAM_DOMAIN: TEAM,
		ACCESS_AUD_HUB: "aud-hub",
		ACCESS_AUD_ADMIN: "aud-admin",
		ACCESS_AUD_RUNNER: "aud-runner",
	});
	const store = new RunnerStore(join(tmp, "hub.db"));
	tickets = new TicketStore(join(tmp, "tickets.db"), undefined, [
		...repos,
		{ name: longRepo, path: longRepo },
	]);
	web = await webDirs();
	const built = buildWeb(web);
	const hub = await startHub({
		config,
		web,
		runners: store,
		tickets,
		repos,
		log: () => {},
	});
	server = hub.server;
	made = hub.made;
	const http = hub.http;

	const paths = {
		configDir: join(tmp, "config"),
		stateDir: join(tmp, "state"),
	};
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
	store.add(runnerKey.pub, "NOVA", "nova");
	runner = new Runner({
		paths,
		hubUrl: `${hub.base}/runner/ws`,
		hubHeaders: async () => ({
			"Cf-Access-Jwt-Assertion": await jwt(
				{ common_name: "fox.access" },
				"aud-runner",
			),
		}),
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: () => {},
		selfCheckIntervalMs: 60_000,
	});
	await runner.start();
	device = await connectDevice(hub.base, deviceKey, runnerKey.pub);
	await Promise.all([built, launchBrowser().catch(() => {})]);
	try {
		admin = await openAdmin(http, ownerHeaders);
		await pairInPage(admin.page, controlSocket(paths), "Playwright #48");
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

/** A browser test at a viewport size: without Chromium it fails with the install command. */
const btest = (
	name: string,
	size: { width: number; height: number },
	fn: (page: Page) => Promise<void>,
) =>
	test(name, async () => {
		await launchBrowser();
		assert.ok(admin, "the page paired in before()");
		// One page for the file: each test reports only its own errors.
		admin.errors.length = 0;
		await admin.page.setViewportSize(size);
		await fn(admin.page);
		await sleep(100);
		assert.deepEqual(admin.errors, []);
	});

const dev = () => device as DeviceClient;
const results = async (sessionId: string) =>
	(
		await dev().request<SessionHistory, "session.history">("session.history", {
			sessionId,
			fromSeq: 0,
		})
	).events.filter((e) => (e.event as { type?: string }).type === "result");
/** A session by the second device in `cwd`, after its first result. */
async function create(prompt: string, cwd = longRepo) {
	const { sessionId } = await dev().request<
		{ sessionId: string },
		"session.create"
	>("session.create", { cwd, prompt });
	await waitFor(async () => (await results(sessionId)).length > 0, "result");
	return sessionId;
}
/** One more turn; waits for its result unless told not to. */
async function send(sessionId: string, text: string, wait = true) {
	const before = (await results(sessionId)).length;
	await dev().command("session.send", { sessionId, text });
	if (wait)
		await waitFor(
			async () => (await results(sessionId)).length > before,
			"result",
		);
}

const spec = (title: string, story = `身為擁有者，我想要${title}。`) => ({
	title,
	repo: longRepo,
	story,
	acceptance: [`Given ${title}, When 看, Then 有`],
});

// ---- page helpers ----

const chat = (page: Page) => page.locator("fox-app main > fox-chat");
const items = (page: Page) => chat(page).locator("section.pane.chat .items");

/** Go to a hash route. */
async function route(page: Page, hash: string) {
	await page.evaluate((h) => {
		location.hash = h;
	}, hash);
}
/** The 對話 tab as last left (a session or the 新對話 form may be open). */
async function toChat(page: Page) {
	await button(page.locator("nav.tabs"), "Chat").click();
	await chat(page).waitFor();
}
async function openSession(page: Page, id: string) {
	await route(page, "#/chat");
	await chat(page).waitFor();
	await chat(page).locator(`button.session[data-session="${id}"]`).click();
	await chat(page)
		.locator(`button.session.active[data-session="${id}"]`)
		.waitFor({ state: "attached" });
	await items(page).waitFor();
}

type Box = { left: number; right: number; width: number };
const box = (l: Locator): Promise<Box> =>
	l.evaluate((e) => {
		const r = e.getBoundingClientRect();
		return { left: r.left, right: r.right, width: r.width };
	});
/** The width inside an element's padding. */
const innerWidth = (l: Locator) =>
	l.evaluate((e) => {
		const s = getComputedStyle(e);
		return (
			e.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight)
		);
	});
const near = (a: number, b: number, what: string) =>
	assert.ok(Math.abs(a - b) <= 1, `${what}: ${a} vs ${b}`);

/** Neither the document nor `l` scrolls sideways. */
async function noSideScroll(page: Page, l: Locator, what: string) {
	const doc = await page.evaluate(() => ({
		sw: document.documentElement.scrollWidth,
		cw: document.documentElement.clientWidth,
	}));
	assert.ok(
		doc.sw <= doc.cw,
		`document scrolls sideways (${what}): ${doc.sw} > ${doc.cw}`,
	);
	const e = await l.evaluate((e) => ({
		sw: e.scrollWidth,
		cw: e.clientWidth,
	}));
	assert.ok(e.sw <= e.cw, `${what} scrolls sideways: ${e.sw} > ${e.cw}`);
}

/**
 * `l` overflows along `axis`, shows no scrollbar (it takes no room:
 * client size = offset size less borders, also with the mouse over it),
 * and the wheel still scrolls it.
 */
async function hiddenScroll(
	page: Page,
	l: Locator,
	axis: "y" | "x",
	what: string,
) {
	await l.evaluate((e) => {
		e.scrollTop = 0;
		e.scrollLeft = 0;
	});
	await l.scrollIntoViewIfNeeded();
	await l.hover();
	const m = await l.evaluate((e: HTMLElement) => {
		// No inner functions: tsx would wrap them in a helper the page lacks.
		const s = getComputedStyle(e);
		return {
			scrollbar: s.scrollbarWidth,
			overflowY: e.scrollHeight > e.clientHeight,
			overflowX: e.scrollWidth > e.clientWidth,
			cw: e.clientWidth,
			w:
				e.offsetWidth -
				parseFloat(s.borderLeftWidth) -
				parseFloat(s.borderRightWidth),
			ch: e.clientHeight,
			h:
				e.offsetHeight -
				parseFloat(s.borderTopWidth) -
				parseFloat(s.borderBottomWidth),
		};
	});
	assert.ok(axis === "y" ? m.overflowY : m.overflowX, `${what} overflows`);
	assert.equal(m.scrollbar, "none", `${what}: scrollbar-width`);
	assert.equal(m.cw, m.w, `${what}: a scrollbar takes width`);
	assert.equal(m.ch, m.h, `${what}: a scrollbar takes height`);
	const pos = () =>
		l.evaluate((e, a) => (a === "y" ? e.scrollTop : e.scrollLeft), axis);
	const was = await pos();
	await page.mouse.wheel(axis === "x" ? 200 : 0, axis === "y" ? 200 : 0);
	await waitFor(async () => (await pos()) > was, `${what} scrolls by wheel`);
}

// ---- FOX-48 ----

describe("page layout (FOX-48)", () => {
	let draft: number;
	let tall: number;
	before(async () => {
		draft = tickets.create(spec("長路徑的草稿"), "user").id;
		tall = tickets.create(
			spec(
				"很長的工單",
				Array.from({ length: 120 }, (_, i) => `第 ${i + 1} 行`).join("\n"),
			),
			"user",
		).id;
		for (let i = 0; i < 14; i++) tickets.create(spec(`填滿側欄 ${i}`), "user");
	});

	btest(
		"a ticket on a long off-list repo, 1400px wide: the ticket list does not scroll sideways, its repo filter ends inside the sidebar and cuts its text with an ellipsis [FOX-48 AC1]",
		{ width: 1400, height: 900 },
		async (page) => {
			await reloadTickets(page);
			const sel = ticketList(page).locator(".ticket-filter select");
			await sel.selectOption(longRepo);
			try {
				const side = await box(ticketList(page));
				const s = await box(sel);
				assert.ok(
					s.right <= side.right,
					`select ends at ${s.right}, sidebar at ${side.right}`,
				);
				// The chosen option's text is wider than the box: it is cut, with an ellipsis.
				const cut = await sel.evaluate((e: HTMLSelectElement) => {
					const c = document.createElement("canvas").getContext("2d");
					const s = getComputedStyle(e);
					if (!c) return undefined;
					c.font = `${s.fontSize} ${s.fontFamily}`;
					return {
						text: c.measureText(e.selectedOptions[0]?.text ?? "").width,
						box: e.clientWidth,
						overflow: s.textOverflow,
					};
				});
				assert.ok(
					cut && cut.text > cut.box,
					`option text is cut: ${JSON.stringify(cut)}`,
				);
				assert.equal(cut.overflow, "ellipsis");
				await noSideScroll(page, ticketList(page), "ticket list");
			} finally {
				// The filter is saved: later tests see every ticket again.
				await sel.selectOption("");
			}
		},
	);

	btest(
		"a session in a long off-list repo: the session list does not scroll sideways and its repo filter ends inside the sidebar [FOX-48 AC2]",
		{ width: 1400, height: 900 },
		async (page) => {
			const chatId = await create("hello");
			await toChat(page);
			const side = chat(page).locator("nav.sessions");
			await chat(page)
				.locator(`button.session[data-session="${chatId}"]`)
				.waitFor();
			const sel = side.locator(".session-filters select").first();
			await sel.selectOption(longRepo);
			try {
				const sb = await box(side);
				const s = await box(sel);
				assert.ok(
					s.right <= sb.right,
					`select ends at ${s.right}, sidebar at ${sb.right}`,
				);
				await noSideScroll(page, side, "session list");
			} finally {
				await sel.selectOption("");
			}
		},
	);

	btest(
		"a draft on a long off-list repo: in its editor, ＋ 新工單 and 新對話 the repo select fits its form and the page does not scroll sideways [FOX-48 AC3]",
		{ width: 1400, height: 900 },
		async (page) => {
			await openTicket(page, draft);
			await button(detail(page), "Edit").click();
			const form = ticketForm(page);
			await form.waitFor();
			const fits = async (formL: Locator, what: string) => {
				const sel = formL.locator("select").first();
				await sel.waitFor();
				const f = await box(formL);
				const s = await box(sel);
				assert.ok(
					s.width <= f.width,
					`${what}: select ${s.width} > form ${f.width}`,
				);
				assert.ok(s.right <= f.right, `${what}: select ends past the form`);
				await noSideScroll(page, formL, what);
			};
			await fits(form, "draft editor");
			await reloadTickets(page);
			await ticketList(page)
				.getByRole("button", { name: "+ New ticket" })
				.click();
			await fits(ticketNew(page), "+ New ticket");
			await toChat(page);
			await chat(page).getByRole("button", { name: "+ New chat" }).click();
			await fits(chat(page).locator("section.pane.new"), "New chat");
		},
	);

	btest(
		"tall sidebar, chat items and ticket detail and a wide code block: no scrollbar shows or takes room, even under the mouse, and the wheel scrolls them [FOX-48 AC4]; still so now that app.css hides them with scrollbar-width alone [FOX-63 AC3]",
		{ width: 1200, height: 500 },
		async (page) => {
			await openTicket(page, tall);
			await hiddenScroll(page, ticketList(page), "y", "ticket list");
			await hiddenScroll(page, detail(page), "y", "ticket detail");
			const [id] = await Promise.all([
				create(
					`${Array.from({ length: 60 }, (_, i) => `行 ${i}`).join("\n")}\n\`\`\`\n${"wide_code_".repeat(80)}\n\`\`\``,
				),
				...Array.from({ length: 6 }, (_, i) => create(`side ${i}`)),
			]);
			await openSession(page, id);
			await hiddenScroll(
				page,
				chat(page).locator("nav.sessions"),
				"y",
				"session list",
			);
			await hiddenScroll(page, items(page), "y", "chat items");
			const code = items(page).locator(".msg.assistant pre.md-code").first();
			await hiddenScroll(page, code, "x", "code block");
		},
	);

	btest(
		"2400px wide: the ticket detail and the draft editor fill the right column; ＋ 新工單 and 新對話 stay at most 640px [FOX-48 AC5]",
		{ width: 2400, height: 1000 },
		async (page) => {
			const fills = async (pane: Locator, what: string) => {
				const layout = await box(ticketsTab(page).locator(".layout"));
				const side = await box(ticketList(page));
				const p = await box(pane);
				near(p.width, layout.width - side.width, `${what} width`);
				const head = pane.locator(":scope > :visible").first();
				near(
					(await box(head)).width,
					await innerWidth(pane),
					`${what} content width`,
				);
			};
			await openTicket(page, tall);
			await fills(detail(page), "ticket detail");
			await button(detail(page), "Edit").click();
			const form = ticketForm(page);
			await form.waitFor();
			await fills(form, "draft editor");
			await reloadTickets(page);
			await ticketList(page)
				.getByRole("button", { name: "+ New ticket" })
				.click();
			const nt = ticketNew(page);
			await nt.waitFor();
			assert.ok((await box(nt)).width <= 640, "＋ 新工單 ≤ 640px");
			await toChat(page);
			await chat(page).getByRole("button", { name: "+ New chat" }).click();
			const ns = chat(page).locator("section.pane.new");
			await ns.waitFor();
			assert.ok((await box(ns)).width <= 640, "新對話 ≤ 640px");
		},
	);

	btest(
		"2400px wide, a chat with a long paragraph, a tool call and a question card: each fills the items' width less padding [FOX-48 AC6]",
		{ width: 2400, height: 1000 },
		async (page) => {
			const id = await create(`長段落 ${"字".repeat(800)}`);
			await send(id, "TOOL ls -la");
			await send(id, "ASK", false);
			try {
				await openSession(page, id);
				const card = items(page).locator("form.ask");
				await card.waitFor();
				const want = await innerWidth(items(page));
				near(
					(await box(items(page).locator(".msg.assistant").first())).width,
					want,
					"assistant",
				);
				near(
					(await box(items(page).locator("details.tool").first())).width,
					want,
					"tool",
				);
				near((await box(card)).width, want, "question card");
			} finally {
				// The question must not stay waiting for the rest of the file.
				// Refused if the question is already gone; never hides a failure.
				await dev()
					.command("session.interrupt", { sessionId: id })
					.catch(() => {});
			}
		},
	);

	btest(
		"a short user message: left-aligned with the assistant's, as wide as the items less padding, starts with 「>」 on its own background; a pending one still shows as pending [FOX-48 AC7]",
		{ width: 1400, height: 900 },
		async (page) => {
			const id = await create("hi");
			await openSession(page, id);
			const user = items(page).locator(".msg.user").first();
			const reply = items(page).locator(".msg.assistant").first();
			await reply.waitFor();
			const u = await box(user);
			near(u.left, (await box(reply)).left, "left edges");
			near(u.width, await innerWidth(items(page)), "user width");
			const look = await user.evaluate((e) => ({
				prompt: getComputedStyle(e, "::before").content,
				bg: getComputedStyle(e).backgroundColor,
				pageBg: getComputedStyle(document.body).backgroundColor,
			}));
			assert.match(look.prompt, />/);
			assert.notEqual(look.bg, "rgba(0, 0, 0, 0)");
			assert.notEqual(look.bg, look.pageBg);
			// A message the page sent, not yet read by claude.
			await chat(page).locator(".composer textarea").fill("LAG 1000 later");
			await button(chat(page), "Send").click();
			const pending = items(page).locator(".msg.user.pending");
			await pending.waitFor();
			assert.match((await pending.textContent()) ?? "", /Sent/);
			const p = await pending.evaluate((e) => ({
				opacity: getComputedStyle(e).opacity,
				border: getComputedStyle(e).borderTopStyle,
			}));
			assert.ok(
				Number(p.opacity) < 1 || p.border === "dashed",
				"pending looks pending",
			);
			await pending.waitFor({ state: "detached", timeout: 10_000 });
		},
	);

	btest(
		"390px wide: the ticket list, a ticket's detail, a chat and ＋ 新工單 never scroll sideways; the sidebar and 返回 behave as before [FOX-48 AC8]",
		{ width: 390, height: 800 },
		async (page) => {
			await route(page, `#/tickets/FOX-${tall}`);
			await detail(page).waitFor();
			assert.equal(
				await ticketList(page).isVisible(),
				false,
				"list hidden on the detail",
			);
			const back = detail(page).locator("button.back");
			assert.ok(await back.isVisible(), "‹ 清單 shows");
			await noSideScroll(page, detail(page), "ticket detail");
			await back.click();
			await ticketList(page).waitFor({ state: "visible" });
			await noSideScroll(
				page,
				ticketsTab(page).locator(".layout"),
				"ticket list",
			);
			await ticketList(page)
				.locator(`button.session[data-ticket="${tall}"]`)
				.click();
			await detail(page).waitFor();
			assert.equal(
				await ticketList(page).isVisible(),
				false,
				"a row opens the detail alone",
			);
			await back.click();
			await ticketList(page).waitFor({ state: "visible" });
			await ticketList(page)
				.getByRole("button", { name: "+ New ticket" })
				.click();
			const nt = ticketNew(page);
			await nt.waitFor();
			await noSideScroll(page, nt, "+ New ticket");
			await openSession(page, await create("narrow"));
			const side = chat(page).locator("nav.sessions");
			assert.equal(
				await side.isVisible(),
				false,
				"session list hidden in a chat",
			);
			const cback = chat(page).locator("section.pane.chat button.back");
			assert.ok(await cback.isVisible(), "chat 返回 shows");
			await noSideScroll(page, items(page), "chat");
			await cback.click();
			await side.waitFor({ state: "visible" });
		},
	);
});

// ---- FOX-63 ----

describe("scrollbars hidden by scrollbar-width alone (FOX-63)", () => {
	test("app.css has no ::-webkit-scrollbar and hides scrollbars with scrollbar-width: none [FOX-63 AC3]", async () => {
		const css = await readFile(
			new URL("../../hub/web/assets/app.css", import.meta.url),
			"utf8",
		);
		assert.doesNotMatch(css, /::-webkit-scrollbar/);
		assert.match(css, /^\* \{[^}]*scrollbar-width: none/m);
	});

	test("the web build the page runs (tsc -p hub/tsconfig.web.json, built in before()) keeps private fields and ?. as written, with no downlevel helpers [FOX-63 AC2]", async () => {
		assert.ok(web, "built in before()");
		const dir = join(web.distDir, "hub/web/src");
		const files = (await readdir(dir, { recursive: true })).filter((f) =>
			f.endsWith(".js"),
		);
		assert.ok(files.length > 0, "emitted files");
		const js = (
			await Promise.all(files.map((f) => readFile(join(dir, f), "utf8")))
		).join("\n");
		assert.match(js, /this\.#\w+/, "private fields kept");
		assert.match(js, /\?\./, "?. kept");
		assert.doesNotMatch(
			js,
			/__classPrivateField|__awaiter|__addDisposableResource|__esDecorate/,
		);
	});
});
