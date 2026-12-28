/**
 * FOX-29 end to end: the 對話 tab as <fox-chat> and claude's question
 * cards as <fox-ask-card>, in headless Chromium (fixtures/browser.ts). One hub
 * with web build, a NOVA runner with the fake claude, the page paired with it
 * the way the owner does, and a DeviceClient (a second paired device) to set
 * sessions up and read their history. The chat tests that ran on the DOM
 * shim in e2e.test.ts (composer #14, markdown #20, 新對話 #7) run here now.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	type SessionHistory,
	type SessionInfo,
	type SigningKey,
} from "@fox/shared";
import type { Locator, Page } from "playwright";
import { loadConfig } from "../../hub/src/config.ts";
import { RunnerStore } from "../../hub/src/runners.ts";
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
	webDirs,
} from "./fixtures/browser.ts";
import { connectDevice, startHub, type TestHub } from "./fixtures/hub.ts";
import { noisyPng, png } from "./fixtures/png.mjs";
import { namedRepos } from "./fixtures/repos.ts";
import { colorOf, oldTagCount, tagLook, tagsReady } from "./fixtures/tag.ts";
import { gitRepo, sleep, waitFor } from "./fixtures/util.ts";

const named = namedRepos();
const REPOS = named.repos;

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const WEB_SRC = new URL("../../hub/web/", import.meta.url);

let tmp: string;
let repo: string;
let server: TestHub["server"] | undefined;
let made: TestHub["made"] | undefined;
let runner: Runner | undefined;
let device: DeviceClient | undefined;
let admin: AdminPage | undefined;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;
let paths: RunnerPaths;
let makeRunner: () => Runner;

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-chat-"));
	repo = await gitRepo(join(tmp, "repo"));
	await mkdir(join(repo, ".claude", "commands"), { recursive: true });
	await writeFile(join(repo, ".claude", "commands", "ticket-check.md"), "x");
	const config = loadConfig({
		OWNER_EMAILS: OWNER,
		ACCESS_TEAM_DOMAIN: TEAM,
		ACCESS_AUD_HUB: "aud-hub",
		ACCESS_AUD_ADMIN: "aud-admin",
		ACCESS_AUD_RUNNER: "aud-runner",
	});
	const store = new RunnerStore(join(tmp, "hub.db"));
	web = await webDirs();
	const built = buildWeb(web);
	const hub = await startHub({
		config,
		web,
		runners: store,
		repos: REPOS,
		log: () => {},
	});
	server = hub.server;
	made = hub.made;
	const base = hub.base;
	const http = hub.http;

	paths = { configDir: join(tmp, "config"), stateDir: join(tmp, "state") };
	await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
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
	makeRunner = () =>
		new Runner({
			paths,
			hubUrl: `${base}/runner/ws`,
			hubHeaders: async () => ({
				"Cf-Access-Jwt-Assertion": await jwt(
					{ common_name: "fox.access" },
					"aud-runner",
				),
			}),
			claude: { bin: process.execPath, prefixArgs: [FAKE] },
			log: () => {},
			slashProbeTimeoutMs: 1500,
			selfCheckIntervalMs: 60_000,
		});
	runner = makeRunner();
	await runner.start();
	device = await connectDevice(base, deviceKey, runnerKey.pub);
	await built;
	await launchBrowser().catch(() => {});
	try {
		admin = await openAdmin(http, ownerHeaders);
		await pairInPage(admin.page, controlSocket(paths), "Playwright #29");
		await admin.page.locator("nav.tabs").waitFor({ state: "visible" });
	} catch {
		// Each test fails on its own (launchBrowser says why).
	}
});

after(() => named.remove());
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
		await fn(admin.page);
		await sleep(100);
		assert.deepEqual(admin.errors, []);
	});

const dev = () => device as DeviceClient;
const history = async (sessionId: string) =>
	(
		await dev().request<SessionHistory, "session.history">("session.history", {
			sessionId,
			fromSeq: 0,
		})
	).events.map((e) => e.event as Record<string, unknown>);
const list = async () =>
	(
		await dev().request<{ sessions: SessionInfo[] }, "session.list">(
			"session.list",
			{},
		)
	).sessions;
const info = async (id: string) =>
	(await list()).find((s) => s.sessionId === id);
const results = async (id: string) =>
	(await history(id)).filter((e) => e.type === "result");
const users = async (id: string) =>
	(await history(id)).filter(
		(e) =>
			e.type === "user" &&
			!JSON.stringify(e).includes('"tool_result"') &&
			!e.isReplay,
	);
/** A session by the second device; waits for its first result unless told not to. */
async function create(
	prompt: string,
	o: { cwd?: string; wait?: boolean } = {},
) {
	const { sessionId } = await dev().request<
		{ sessionId: string },
		"session.create"
	>("session.create", { cwd: o.cwd ?? repo, prompt });
	if (o.wait !== false)
		await waitFor(
			async () => (await results(sessionId)).length > 0,
			"first result",
		);
	return sessionId;
}

const chat = (page: Page) => page.locator("fox-app main > fox-chat");
const pane = (page: Page) => chat(page).locator("section.pane.chat");
/** A session's row in the list. */
const row = (page: Page, id: string) =>
	chat(page).locator(`button.session[data-session="${id}"]`);
const items = (page: Page) => pane(page).locator(".items");
const box = (page: Page) => pane(page).locator(".composer textarea");
const menu = (page: Page) => pane(page).locator(".composer .slash-menu");
async function toChatTab(page: Page) {
	await page
		.locator("nav.tabs")
		.getByRole("button", { name: "Chat", exact: true })
		.click();
	await chat(page).waitFor();
}
/** Click the session in the list; its pane shows. */
async function openSession(page: Page, id: string) {
	await toChatTab(page);
	await chat(page).locator(`button.session[data-session="${id}"]`).click();
	await waitFor(
		async () =>
			(await chat(page)
				.locator(`button.session.active[data-session="${id}"]`)
				.count()) === 1,
		"row active",
	);
	await pane(page).waitFor();
}
/** The tag names inside an element. */
const tags = (l: Locator) =>
	l.evaluate((e) => [
		...new Set([...e.querySelectorAll("*")].map((x) => x.tagName)),
	]);
const assistantText = (page: Page, text: string) =>
	items(page).locator(".msg.assistant").filter({ hasText: text });

// ---- FOX-29 ----

describe("chat as fox-chat and question cards as fox-ask-card (FOX-29)", () => {
	btest(
		"clicking a session shows its history in fox-chat; a message sent there gets the fake claude's reply [FOX-29 AC1]",
		async (page) => {
			const id = await create("AC1 你好");
			await openSession(page, id);
			assert.equal(
				await chat(page).evaluate((e) => {
					const c = customElements.get("fox-chat");
					return !!c && e instanceof c;
				}),
				true,
				"fox-chat upgraded",
			);
			await items(page)
				.locator(".msg.user")
				.filter({ hasText: "AC1 你好" })
				.waitFor();
			await assistantText(page, "echo: AC1 你好").waitFor();
			assert.equal(
				await pane(page).locator(".chat-head strong").textContent(),
				"AC1 你好",
			);
			await box(page).fill("第二句");
			await pane(page).getByRole("button", { name: "Send" }).click();
			await assistantText(page, "echo: 第二句").waitFor();
			assert.equal(await box(page).inputValue(), "", "sent box empties");
			await waitFor(
				async () =>
					(await results(id)).some((r) => r.result === "echo: 第二句"),
				"the runner saw it",
			);
		},
	);

	btest(
		"an AskUserQuestion from the fake claude shows fox-ask-card; picking an option and 送出 shows the answer on the card and claude goes on [FOX-29 AC2]",
		async (page) => {
			const id = await create("ASK", { wait: false });
			await waitFor(
				async () =>
					(await history(id)).some((e) => e.type === "control_request"),
				"the question asked",
			);
			await openSession(page, id);
			const card = items(page).locator("fox-ask-card");
			await card.waitFor();
			assert.equal(
				await card.evaluate((e) => {
					const c = customElements.get("fox-ask-card");
					return !!c && e instanceof c;
				}),
				true,
				"fox-ask-card upgraded",
			);
			await card.getByText("Color: Which color?").waitFor();
			await pane(page)
				.getByText("Claude is waiting for your answer above")
				.waitFor();
			assert.equal(await box(page).isDisabled(), true, "no send while asked");
			await card.locator('input[value="Blue"]').check();
			await card.getByRole("button", { name: "Send" }).click();
			await card.getByText("Claude asks · Answered").waitFor();
			await card
				.locator(".sub")
				.filter({ hasText: 'answered: {"Which color?":"Blue"}' })
				.waitFor();
			// claude went on: its reply is the answer, then the turn's result.
			await assistantText(page, "Blue").waitFor();
			await items(page).locator(".result.ok").last().waitFor();
			assert.equal((await results(id)).at(-1)?.result, "Blue");
			assert.equal(await box(page).isDisabled(), false);
			assert.equal(await card.locator("form").count(), 0, "no form left");
		},
	);

	btest(
		"half-typed text in the chat box stays, focused, while the same session gets a new assistant message (and the list refreshes) [FOX-29 AC3]",
		async (page) => {
			const id = await create("AC3 起點");
			await openSession(page, id);
			await box(page).fill("SLEEP 1500");
			await pane(page).getByRole("button", { name: "Send" }).click();
			await waitFor(async () => (await box(page).inputValue()) === "", "sent");
			await box(page).click();
			await page.keyboard.type("打到一半");
			await box(page).evaluate((e) => {
				(e as unknown as { foxMark: boolean }).foxMark = true;
			});
			// Another session meanwhile: session.created and its init refresh the list.
			await create("AC3 旁邊的", { wait: false });
			await chat(page)
				.locator("button.session")
				.filter({ hasText: "AC3 旁邊的" })
				.waitFor();
			await assistantText(page, "echo: SLEEP 1500").waitFor();
			await items(page).locator(".result.ok").nth(1).waitFor();
			const focus = await page.evaluate(() => {
				const a = document.activeElement as
					| (HTMLTextAreaElement & { foxMark?: boolean })
					| null;
				return { mark: a?.foxMark === true, value: a?.value };
			});
			assert.deepEqual(focus, { mark: true, value: "打到一半" });
			await page.keyboard.type("的字");
			assert.equal(await box(page).inputValue(), "打到一半的字");
			// Clicking the open session again, or another tab and back, keeps it.
			await openSession(page, id);
			await assistantText(page, "echo: SLEEP 1500").waitFor();
			assert.equal(await box(page).inputValue(), "打到一半的字");
			await page
				.locator("nav.tabs")
				.getByRole("button", { name: "Runners", exact: true })
				.click();
			await toChatTab(page);
			assert.equal(await box(page).inputValue(), "打到一半的字");
		},
	);

	btest(
		"typing / in a session with slash commands, then ↓ and Enter: the box holds the picked command, the menu closes, nothing is sent [FOX-29 AC4]",
		async (page) => {
			const id = await create("AC4 斜線");
			await openSession(page, id);
			const sentBefore = (await users(id)).length;
			await box(page).click();
			await page.keyboard.type("/");
			await menu(page).waitFor({ state: "visible" });
			const names = await menu(page)
				.locator("[role=option] .slash-name")
				.allTextContents();
			assert.ok(names.includes("/ticket-check"), names.join(","));
			assert.match(
				(await menu(page).locator("[role=option].active").textContent()) ?? "",
				new RegExp(`^${names[0]}`),
			);
			await page.keyboard.press("ArrowDown");
			assert.match(
				(await menu(page).locator("[role=option].active").textContent()) ?? "",
				new RegExp(`^${names[1]}`),
			);
			await page.keyboard.press("Enter");
			assert.equal(await box(page).inputValue(), `${names[1]} `);
			assert.equal(await menu(page).isVisible(), false, "menu closed");
			await sleep(500);
			assert.equal((await users(id)).length, sentBefore, "nothing sent");
			assert.equal(
				await page.evaluate(() => document.activeElement?.tagName),
				"TEXTAREA",
			);
		},
	);

	btest(
		"a long transcript is scrolled to its end when opened and again after another tab (#29)",
		async (page) => {
			const id = await create("BIG 30000");
			await openSession(page, id);
			await items(page).locator(".result.ok").waitFor();
			const atEnd = () =>
				items(page).evaluate((e) => ({
					tall: e.scrollHeight > e.clientHeight * 2,
					end: e.scrollHeight - e.scrollTop - e.clientHeight < 2,
				}));
			await waitFor(async () => (await atEnd()).end, "at the end");
			assert.equal((await atEnd()).tall, true, "longer than the box");
			await page
				.locator("nav.tabs")
				.getByRole("button", { name: "Runners", exact: true })
				.click();
			await toChatTab(page);
			assert.deepEqual(await atEnd(), { tall: true, end: true });
		},
	);
});

// ---- moved from the DOM shim (e2e.test.ts) ----

describe("chat box in Chromium: grows with its text, completes slash commands (FOX-14)", () => {
	btest(
		"6 lines: the box grows to show them all; past its max it scrolls [FOX-14 AC1]",
		async (page) => {
			const id = await create("#14 長度");
			await openSession(page, id);
			const t = box(page);
			const size = () =>
				t.evaluate((e) => ({
					h: e.getBoundingClientRect().height,
					overflow: getComputedStyle(e).overflowY,
					max: Number.parseFloat(getComputedStyle(e).maxHeight),
					fits: e.scrollHeight <= e.clientHeight,
				}));
			await t.click();
			const one = await size();
			assert.ok(one.fits, "one line, nothing to scroll");
			await page.keyboard.type("1\n2\n3\n4\n5\n6");
			const six = await size();
			assert.ok(six.h > one.h * 3, `${six.h} vs ${one.h}`);
			assert.ok(six.fits, "all 6 lines shown, nothing to scroll");
			await page.keyboard.type("\n7\n8\n9\n10\n11\n12\n13\n14\n15\n16\n17\n18");
			const many = await size();
			assert.ok(
				Math.abs(many.h - many.max) < 1,
				`${many.h} at max ${many.max}`,
			);
			assert.equal(many.overflow, "auto", "scrolls past the max");
			assert.equal(many.fits, false, "more than it shows");
			// Emptied: back to one line.
			await page.keyboard.press("ControlOrMeta+a");
			await page.keyboard.press("Backspace");
			assert.ok(Math.abs((await size()).h - one.h) < 1);
			// No drag handle; the stylesheet caps it.
			assert.equal(await t.evaluate((e) => getComputedStyle(e).resize), "none");
			const css = await readFile(new URL("assets/app.css", WEB_SRC), "utf8");
			assert.match(
				css,
				/\.composer textarea \{[^}]*resize: none[^}]*field-sizing: content[^}]*max-height:/,
			);
		},
	);

	btest(
		"typing / lists the cwd's commands, no TUI-only ones; it filters, and closes past the first token [FOX-14 AC2]",
		async (page) => {
			const id = await create("#14 清單");
			await openSession(page, id);
			await box(page).click();
			await page.keyboard.type("/");
			await menu(page).waitFor({ state: "visible" });
			const names = await menu(page)
				.locator("[role=option] .slash-name")
				.allTextContents();
			for (const n of ["/ticket-check", "/compact", "/review"])
				assert.ok(names.includes(n), names.join(","));
			assert.ok(
				!names.includes("/doctor") && !names.includes("/color"),
				names.join(","),
			);
			await page.keyboard.type("re");
			assert.deepEqual(
				await menu(page).locator("[role=option] .slash-name").allTextContents(),
				["/review"],
			);
			await page.keyboard.type("view x");
			assert.equal(await menu(page).isVisible(), false);
			// Only while the caret is in the first token.
			await box(page).fill("hello /re");
			await box(page).press("End");
			assert.equal(await menu(page).isVisible(), false);
		},
	);

	btest(
		"dropdown open: Enter, Ctrl+Enter and Tab complete and do not send; closed, Enter is a newline and Ctrl+Enter sends [FOX-14 AC3]",
		async (page) => {
			const id = await create("#14 補完");
			await openSession(page, id);
			const t = box(page);
			const typeFresh = async (s: string) => {
				await t.fill("");
				await t.click();
				await page.keyboard.type(s);
				await menu(page).waitFor({ state: "visible" });
			};
			await typeFresh("  /com");
			assert.match(
				(await menu(page).locator("[role=option].active").textContent()) ?? "",
				/^\/compact/,
			);
			await page.keyboard.press("Enter");
			assert.equal(await t.inputValue(), "  /compact ");
			assert.equal(await menu(page).isVisible(), false);
			await typeFresh("/re");
			await page.keyboard.press("ControlOrMeta+Enter");
			assert.equal(await t.inputValue(), "/review ");
			await typeFresh("/t");
			await page.keyboard.press("Tab");
			assert.equal(await t.inputValue(), "/ticket-check ");
			assert.equal(
				await page.evaluate(() => document.activeElement?.tagName),
				"TEXTAREA",
				"Tab stays in the box",
			);
			assert.equal((await users(id)).length, 1, "nothing sent yet");
			// Closed: Enter is a newline, Ctrl+Enter sends.
			await page.keyboard.type("x");
			await page.keyboard.press("Enter");
			assert.equal(await t.inputValue(), "/ticket-check x\n");
			await page.keyboard.press("ControlOrMeta+Enter");
			await waitFor(
				async () => (await users(id)).length === 2,
				"Ctrl+Enter sent",
			);
			await waitFor(async () => (await t.inputValue()) === "", "box emptied");
		},
	);

	btest(
		"the probe fails: no dropdown, typing and sending work [FOX-14 AC5]",
		async (page) => {
			const dir = await gitRepo(join(tmp, "broken"));
			await writeFile(join(dir, ".fake-slash-fail"), "");
			const id = await create("#14 壞掉", { cwd: dir });
			await openSession(page, id);
			await box(page).click();
			await page.keyboard.type("/");
			await sleep(800);
			assert.equal(await menu(page).isVisible(), false, "no dropdown");
			await page.keyboard.type("compact please");
			await page.keyboard.press("Enter");
			assert.equal(await box(page).inputValue(), "/compact please\n");
			await page.keyboard.press("Backspace");
			await page.keyboard.press("ControlOrMeta+Enter");
			await assistantText(page, "echo: /compact please").waitFor();
		},
	);
});

describe("assistant messages as markdown in Chromium (FOX-20)", () => {
	/** A session whose fake claude replies `echo: <prompt>`, open in the page; its assistant message. */
	async function reply(page: Page, prompt: string): Promise<Locator> {
		const id = await create(prompt);
		await openSession(page, id);
		const a = items(page).locator(".msg.assistant").last();
		await a.waitFor();
		return a;
	}
	/** A blank line keeps markdown on its own lines after 「echo: 」. */
	const md = (s: string) => `\n\n${s}`;
	const texts = (l: Locator) => l.allTextContents();

	btest(
		"headings, bold, lists, a table and a code block are laid out, not raw symbols [FOX-20 AC1]",
		async (page) => {
			const a = await reply(
				page,
				md(
					[
						"# 標題",
						"",
						"這是 **粗體** 和 *斜體* 與 ~~刪除~~，`inline` 程式碼。",
						"",
						"- 第一項",
						"- [x] 做完的",
						"  - 巢狀",
						"",
						"1. 一",
						"2. 二",
						"",
						"| 名稱 | 值 |",
						"|:--|--:|",
						"| a | **1** |",
						"",
						"```ts",
						"const x = 1;",
						"```",
						"",
						"> 引用",
						"",
						"[連結](https://example.com/doc)",
					].join("\n"),
				),
			);
			assert.deepEqual(await texts(a.locator("h1")), ["標題"]);
			assert.deepEqual(await texts(a.locator("strong")), ["粗體", "1"]);
			assert.deepEqual(await texts(a.locator("em")), ["斜體"]);
			assert.deepEqual(await texts(a.locator("del")), ["刪除"]);
			assert.equal(await a.locator("> ul > li").count(), 2);
			const done = a.locator('input[type="checkbox"]');
			assert.equal(await done.isChecked(), true);
			assert.equal(await done.isDisabled(), true);
			assert.equal(await a.locator("ul ul").count(), 1, "nested list");
			assert.deepEqual(await texts(a.locator("ol > li")), ["一", "二"]);
			assert.deepEqual(await texts(a.locator("th")), ["名稱", "值"]);
			assert.deepEqual(
				await a
					.locator("td")
					.evaluateAll((ts) => ts.map((t) => [t.textContent, t.className])),
				[
					["a", "al-left"],
					["1", "al-right"],
				],
			);
			const pre = a.locator("pre");
			assert.equal(await pre.getAttribute("data-lang"), "ts");
			assert.equal(await pre.locator("code").textContent(), "const x = 1;");
			assert.equal(await a.locator("blockquote").textContent(), "引用");
			const link = a.locator("a");
			assert.equal(await link.getAttribute("href"), "https://example.com/doc");
			assert.equal(await link.getAttribute("target"), "_blank");
			assert.equal(await link.getAttribute("rel"), "noopener noreferrer");
			const text = (await a.textContent()) ?? "";
			for (const raw of ["**", "~~", "```", "|", "# ", "- [x]", "> ", "]("])
				assert.ok(!text.includes(raw), `${raw} in ${text}`);
		},
	);

	btest(
		"<script> and <img onerror> in a reply stay text and make no element [FOX-20 AC2]",
		async (page) => {
			await page.evaluate(() => {
				(window as unknown as { foxAlert: number }).foxAlert = 0;
				window.alert = () => {
					(window as unknown as { foxAlert: number }).foxAlert++;
				};
			});
			const evil = [
				"<script>alert(1)</script>",
				"",
				'<img src=x onerror="alert(2)">',
				"",
				"**粗體 <b>raw</b>** and `<i>code</i>`",
				"",
				"| <script>x</script> |",
				"|--|",
				"| <img src=y onerror=alert(3)> |",
			].join("\n");
			const a = await reply(page, md(evil));
			const seen = await tags(a);
			for (const t of ["SCRIPT", "IMG", "B", "I", "IFRAME", "STYLE"])
				assert.ok(!seen.includes(t), `no <${t.toLowerCase()}> element`);
			const text = (await a.textContent()) ?? "";
			assert.ok(text.includes("<script>alert(1)</script>"), text);
			assert.ok(text.includes('<img src=x onerror="alert(2)">'), text);
			assert.ok(text.includes("<b>raw</b>") && text.includes("<i>code</i>"));
			assert.ok(text.includes("<img src=y onerror=alert(3)>"), text);
			const handlers = await a.evaluate((e) =>
				[e, ...e.querySelectorAll("*")].flatMap((x) =>
					[...x.attributes]
						.map((at) => at.name)
						.filter((n) => n.startsWith("on")),
				),
			);
			assert.deepEqual(handlers, []);
			assert.equal(
				await page.evaluate(
					() => (window as unknown as { foxAlert: number }).foxAlert,
				),
				0,
			);
			// The renderer only builds nodes; it never parses HTML.
			for (const f of [
				"markdown.ts",
				"chat-items.ts",
				"dom.ts",
				"chat.ts",
				"ask-card.ts",
			]) {
				const src = await readFile(new URL(`src/${f}`, WEB_SRC), "utf8");
				assert.doesNotMatch(
					src,
					/innerHTML|outerHTML|insertAdjacentHTML|DOMParser|createContextualFragment|document\.write/,
					f,
				);
			}
		},
	);

	btest(
		"a markdown image is a new-tab link, not an <img> that would fetch example.com [FOX-20 AC3]",
		async (page) => {
			const asked: string[] = [];
			const watch = (r: { url(): string }) => {
				if (r.url().includes("example.com")) asked.push(r.url());
			};
			page.on("request", watch);
			const a = await reply(
				page,
				md("看圖 ![a](https://example.com/x.png) 這裡"),
			);
			assert.ok(!(await tags(a)).includes("IMG"), "no <img>");
			const withUrl = await a.evaluate((e) =>
				[...e.querySelectorAll("*")]
					.filter((x) =>
						[...x.attributes].some((at) => at.value.includes("example.com")),
					)
					.map((x) => ({
						tag: x.tagName,
						href: x.getAttribute("href"),
						target: x.getAttribute("target"),
						rel: x.getAttribute("rel"),
						text: x.textContent,
					})),
			);
			assert.equal(withUrl.length, 1, "only one element mentions the URL");
			assert.deepEqual(withUrl[0], {
				tag: "A",
				href: "https://example.com/x.png",
				target: "_blank",
				rel: "noopener noreferrer",
				text: withUrl[0].text,
			});
			assert.match(withUrl[0].text ?? "", /a/);
			await sleep(300);
			page.off("request", watch);
			assert.deepEqual(asked, [], "nothing fetched from example.com");
		},
	);

	btest(
		"javascript: and other non-http links are not clickable [FOX-20 AC4]",
		async (page) => {
			const a = await reply(
				page,
				md(
					[
						"[點我](javascript:alert(1)) [大寫](JaVaScRiPt:alert(2))",
						"[資料](data:text/html,<script>alert(3)</script>) [檔案](file:///etc/passwd)",
						"[相對](/admin/api/tickets) [協定相對](//evil.example/x)",
						"<javascript:alert(4)> ![圖](javascript:alert(5))",
						"[空白](java\tscript:alert(6))",
						"[好的](https://ok.example/) <mailto:me@example.com>",
					].join("\n"),
				),
			);
			assert.deepEqual(
				await a
					.locator("a")
					.evaluateAll((as) => as.map((x) => x.getAttribute("href"))),
				["https://ok.example/", "mailto:me@example.com"],
			);
			const text = (await a.textContent()) ?? "";
			for (const label of ["點我", "大寫", "資料", "檔案", "相對", "協定相對"])
				assert.ok(text.includes(label), `${label} still shown as text`);
		},
	);

	btest(
		"a very wide table or long code line scrolls in its own box at phone width [FOX-20 AC5]",
		async (page) => {
			const cols = Array.from({ length: 14 }, (_, k) => `欄位${k}`);
			const wide = [
				`| ${cols.join(" | ")} |`,
				`|${cols.map(() => "---").join("|")}|`,
				`| ${cols.map((c) => `${c}_${"x".repeat(30)}`).join(" | ")} |`,
				"",
				"```",
				`const line = "${"y".repeat(400)}";`,
				"```",
			].join("\n");
			const a = await reply(page, md(wide));
			const before = page.viewportSize();
			await page.setViewportSize({ width: 390, height: 800 });
			try {
				const tableBox = a.locator("div.md-table");
				assert.equal(
					await tableBox.evaluate((e) => e.firstElementChild?.tagName),
					"TABLE",
				);
				const code = a.locator("pre.md-code");
				assert.ok(
					((await code.locator("code").textContent()) ?? "").includes(
						"y".repeat(400),
					),
				);
				for (const l of [tableBox, code]) {
					const m = await l.evaluate((e) => ({
						overflow: getComputedStyle(e).overflowX,
						scrolls: e.scrollWidth > e.clientWidth,
						right: e.getBoundingClientRect().right,
					}));
					assert.equal(m.overflow, "auto");
					assert.ok(m.scrolls, "wider than its box: it scrolls");
					assert.ok(m.right <= 390, `inside the viewport (${m.right})`);
				}
				const fits = await page.evaluate(() => ({
					doc: document.documentElement.scrollWidth,
					msg:
						document
							.querySelector(".msg.assistant:last-of-type")
							?.getBoundingClientRect().right ?? 0,
				}));
				assert.ok(
					fits.doc <= 390,
					`page does not scroll sideways (${fits.doc})`,
				);
				assert.ok(fits.msg <= 390, `message fits (${fits.msg})`);
				// One column at phone width: the list is hidden, the chat fills it.
				assert.equal(
					await chat(page).locator("nav.sessions").isVisible(),
					false,
				);
			} finally {
				if (before) await page.setViewportSize(before);
			}
		},
	);

	btest(
		"user messages and tool input / output with markdown symbols stay as typed [FOX-20 AC6]",
		async (page) => {
			const sym = "**粗** `c` # h\n| a | b |\n|--|--|\n- [x] t <b>x</b>";
			await reply(page, `TOOL ${sym}`);
			const user = items(page).locator(".msg.user").last();
			// Its time (FOX-219) is the one element next to the text.
			assert.deepEqual(
				await user.evaluate((e) => [
					[...e.children].map((c) => c.tagName),
					[...e.childNodes]
						.filter((n) => n.nodeType === Node.TEXT_NODE)
						.map((n) => n.textContent),
				]),
				[["TIME"], [`TOOL ${sym}`]],
				"user text is one text node",
			);
			const tool = items(page).locator("details.tool").last();
			assert.equal(
				await tool.locator(".tool-sum").textContent(),
				"**粗** `c` # h",
			);
			await tool.locator("summary").click();
			const out = tool.locator("pre");
			assert.equal(await out.evaluate((e) => e.children.length), 0);
			assert.equal(await out.textContent(), sym);
			for (const l of [user, tool]) {
				const seen = await tags(l);
				for (const t of ["STRONG", "CODE", "TABLE", "H1", "UL", "B", "INPUT"])
					assert.ok(
						!seen.includes(t),
						`no <${t.toLowerCase()}> in user / tool`,
					);
			}
			// The reply (assistant) does go through markdown.
			const a = items(page).locator(".msg.assistant").last();
			assert.ok((await tags(a)).includes("STRONG"));
		},
	);
});

describe("新對話 in Chromium (FOX-7)", () => {
	const OTHER = REPOS.find((r) => r.name === "other-repo")?.path ?? "";

	btest(
		"新對話: 工作目錄 is a select of the list's names; the last pick is the default; other-repo sends its NOVA path as cwd [FOX-7 AC1] [FOX-7 AC2]",
		async (page) => {
			await toChatTab(page);
			await chat(page).getByRole("button", { name: "+ New chat" }).click();
			const form = chat(page).locator("section.pane.new");
			await form.getByRole("heading", { name: "New chat" }).waitFor();
			const sel = form.getByLabel("Directory");
			assert.deepEqual(
				await sel
					.locator("option")
					.evaluateAll((os) =>
						os.map((o) => [o.textContent, (o as HTMLOptionElement).value]),
					),
				// Valued by name (FOX-59); the cwd sent is the entry's path.
				REPOS.map((r) => [r.name, r.name]),
			);
			// The only text input is the worktree base branch, not a path (FOX-95: the
			// image picker's file input aside).
			assert.deepEqual(
				await form
					.locator("input:not([type=file])")
					.evaluateAll((is) => is.map((i) => i.getAttribute("placeholder"))),
				["Base branch (empty = current branch)"],
			);
			await sel.selectOption({ label: "other-repo" });
			assert.equal(
				await page.evaluate(() => localStorage.getItem("fox.cwd")),
				"other-repo",
				"remembered for every repo picker",
			);
			// A list refresh meanwhile keeps the form as filled.
			await form.getByLabel("Prompt").fill("#7 新對話");
			await create("#7 旁邊的", { wait: false });
			await chat(page)
				.locator("button.session")
				.filter({ hasText: "#7 旁邊的" })
				.waitFor();
			assert.equal(await sel.inputValue(), "other-repo");
			assert.equal(await form.getByLabel("Prompt").inputValue(), "#7 新對話");
			// A fresh form defaults to the last pick.
			await page.reload();
			await toChatTab(page);
			await chat(page).getByRole("button", { name: "+ New chat" }).click();
			assert.equal(await sel.inputValue(), "other-repo");
			await form.getByLabel("Prompt").fill("#7 新對話");
			await form.getByRole("button", { name: "Start" }).click();
			const made = await waitFor(
				async () => (await list()).find((s) => s.title === "#7 新對話"),
				"session.create reached the runner",
			);
			assert.equal(made.cwd, OTHER);
			await pane(page)
				.locator(".chat-head strong")
				.filter({ hasText: /^#7 新對話$/ })
				.waitFor();
			await waitFor(
				async () => (await results(made.sessionId)).length > 0,
				"its turn ends",
			);
			await waitFor(
				async () =>
					(
						await dev().command("session.close", {
							sessionId: made.sessionId,
						})
					).ok,
				"closed",
			);
		},
	);
});

describe("an empty repo list (FOX-36)", () => {
	btest(
		"the hub has no repo list: 新對話 says so and 開始 stays disabled; the list back after a reload works as before (#36)",
		async (page) => {
			await page.route("**/admin/api/repos", (r) =>
				r.fulfill({ json: { repos: [] } }),
			);
			try {
				await page.reload();
				await toChatTab(page);
				await chat(page).getByRole("button", { name: "+ New chat" }).click();
				const form = chat(page).locator("section.pane.new");
				await form.locator("p.no-repos").waitFor();
				assert.match(
					(await form.locator("p.no-repos").textContent()) ?? "",
					/Repos tab/,
				);
				assert.equal(
					await form.getByLabel("Directory").locator("option").count(),
					0,
				);
				await form.getByLabel("Prompt").fill("#36 沒有 repo");
				assert.ok(
					await form.getByRole("button", { name: "Start" }).isDisabled(),
				);
			} finally {
				await page.unroute("**/admin/api/repos");
			}
			await page.reload();
			await toChatTab(page);
			await chat(page).getByRole("button", { name: "+ New chat" }).click();
			const form = chat(page).locator("section.pane.new");
			assert.equal(
				await form.getByLabel("Directory").locator("option").count(),
				REPOS.length,
			);
			assert.equal(await form.locator("p.no-repos").count(), 0);
			assert.ok(await form.getByRole("button", { name: "Start" }).isEnabled());
		},
	);
});

describe("hash routes in the 對話 tab (FOX-27)", () => {
	const hash = (page: Page) => page.evaluate(() => location.hash);

	btest(
		"an existing session: opening /admin#/chat/<its id> opens the 對話 tab on that session [FOX-27 AC3]",
		async (page) => {
			const id = await create("#27 直接打開");
			// A fresh load, not a hash change on the page already open.
			await page.goto("about:blank");
			await page.goto(`/admin#/chat/${id}`);
			await chat(page)
				.locator(`button.session.active[data-session="${id}"]`)
				.waitFor();
			await pane(page)
				.locator(".chat-head strong")
				.filter({ hasText: /^#27 直接打開$/ })
				.waitFor();
			await assistantText(page, "#27 直接打開").first().waitFor();
			assert.equal(
				await page.locator("nav.tabs button.active").getAttribute("aria-label"),
				"Chat",
			);
			assert.equal(await hash(page), `#/chat/${id}`);
			// Clicking another row writes its id; back returns to this one.
			const other = await create("#27 另一個");
			await chat(page)
				.locator(`button.session[data-session="${other}"]`)
				.click();
			assert.equal(await hash(page), `#/chat/${other}`);
			await page.goBack();
			await chat(page)
				.locator(`button.session.active[data-session="${id}"]`)
				.waitFor();
		},
	);

	btest(
		"no hash: the page loads on the 對話 tab [FOX-27 AC6]",
		async (page) => {
			// The tab last open is not remembered anywhere but the hash.
			await page.goto("/admin#/runners");
			await page.locator("fox-app main > fox-runners").waitFor();
			await page.goto("/admin");
			await chat(page).waitFor();
			assert.equal(await hash(page), "");
			assert.equal(
				await page.locator("nav.tabs button.active").getAttribute("aria-label"),
				"Chat",
			);
			assert.equal(
				await page.evaluate(() => localStorage.getItem("fox.tab")),
				null,
			);
		},
	);
});

// ---- FOX-13 ----

describe("中斷 and 撤回 in the chat (FOX-13)", () => {
	const status = (page: Page) => pane(page).locator(".busy");
	/** A turn runs: 「Claude 工作中…」, or what claude does once the list says (#9). */
	const turnShown = (page: Page) =>
		status(page)
			.getByText(/^(Claude is working…|Thinking · \d+s)$/)
			.filter({ visible: true })
			.waitFor();
	const interruptButton = (page: Page) =>
		status(page).locator("button.interrupt");
	const toast = (page: Page) => chat(page).locator("fox-toast .text");
	const pending = (page: Page, text: string) =>
		items(page).locator(".msg.user.pending").filter({ hasText: text });
	const userBubble = (page: Page, text: string) =>
		items(page).locator(".msg.user:not(.pending)").filter({ hasText: text });
	const rowSub = (page: Page, id: string) => row(page, id).locator(".sub");
	/** Type into the open session's box and press 送出. */
	async function say(page: Page, text: string) {
		await box(page).fill(text);
		await pane(page).getByRole("button", { name: "Send" }).click();
		await waitFor(async () => (await box(page).inputValue()) === "", "sent");
	}

	btest(
		"a turn in flight: 中斷 stops it, the label turns 等你說話 and the chat says 已中斷; claude stays and takes the next message [FOX-13 AC1]",
		async (page) => {
			const id = await create("AC1 起點");
			await openSession(page, id);
			await say(page, "SLEEP 30000");
			await turnShown(page);
			await waitFor(
				async () =>
					/Running/.test((await rowSub(page, id).textContent()) ?? ""),
				"the list says a turn runs",
			);
			const started = Date.now();
			await interruptButton(page).click();
			await items(page)
				.locator(".result.interrupted")
				.filter({ hasText: "Interrupted" })
				.waitFor();
			assert.ok(Date.now() - started < 10_000, "did not wait for the turn");
			await status(page).getByText("Idle", { exact: true }).waitFor();
			assert.equal(await interruptButton(page).isVisible(), false);
			await waitFor(
				async () => /Idle/.test((await rowSub(page, id).textContent()) ?? ""),
				"the list says 等你說話",
			);
			const r = await results(id);
			assert.equal(r.at(-1)?.subtype, "error_during_execution");
			assert.equal(
				(await history(id)).some((e) =>
					JSON.stringify(e).includes("echo: SLEEP 30000"),
				),
				false,
				"the turn never finished",
			);
			// The marker line is not a user bubble; the same claude goes on.
			assert.equal(
				await items(page).getByText("[Request interrupted").count(),
				0,
			);
			await say(page, "AC1 之後");
			await assistantText(page, "echo: AC1 之後").waitFor();
			assert.equal(
				new Set(
					(await history(id))
						.filter((e) => e.type === "system" && e.subtype === "init")
						.map((e) => e.pid),
				).size,
				1,
				"no new claude",
			);
		},
	);

	btest(
		"while claude waits on a question, 中斷 still shows and stops the turn [FOX-13 AC1]",
		async (page) => {
			const id = await create("ASK", { wait: false });
			await waitFor(
				async () =>
					(await history(id)).some((e) => e.type === "control_request"),
				"the question asked",
			);
			await openSession(page, id);
			await status(page)
				.getByText("Claude is waiting for your answer above")
				.waitFor();
			await interruptButton(page).click();
			await items(page).locator(".result.interrupted").waitFor();
			await status(page).getByText("Idle", { exact: true }).waitFor();
			assert.equal(await box(page).isDisabled(), false, "can talk again");
			assert.ok(
				(await history(id)).some((e) => e.type === "control_cancel_request"),
				"claude dropped the question",
			);
		},
	);

	btest(
		"no turn running: no 中斷 button, the label says 等你說話, and the runner refuses session.interrupt [FOX-13 AC2]",
		async (page) => {
			const id = await create("AC2 閒著");
			await openSession(page, id);
			await items(page).locator(".result.ok").waitFor();
			await status(page).getByText("Idle", { exact: true }).waitFor();
			assert.equal(await interruptButton(page).count(), 1);
			assert.equal(await interruptButton(page).isVisible(), false);
			await assert.rejects(
				dev().request("session.interrupt", { sessionId: id }),
				/not in a turn/,
			);
			// An ended session: no label, no button.
			await dev().request("session.close", { sessionId: id });
			await waitFor(
				async () => /Ended/.test((await rowSub(page, id).textContent()) ?? ""),
				"ended",
			);
			assert.equal(await status(page).isVisible(), false);
			assert.equal(await interruptButton(page).isVisible(), false);
		},
	);

	btest(
		"a message claude has not read yet: 撤回 takes it out of the chat, back into the box, and claude never gets it [FOX-13 AC4]",
		async (page) => {
			const id = await create("AC4 起點");
			await openSession(page, id);
			await say(page, "SLEEP 4000");
			await turnShown(page);
			await say(page, "AC4 撤回這句");
			const mine = pending(page, "AC4 撤回這句");
			await mine.getByText("Sent, waiting for Claude to read it").waitFor();
			await mine.getByRole("button", { name: "Withdraw" }).click();
			await mine.waitFor({ state: "detached" });
			assert.equal(await box(page).inputValue(), "AC4 撤回這句");
			await assistantText(page, "echo: SLEEP 4000").waitFor();
			await status(page).getByText("Idle", { exact: true }).waitFor();
			await sleep(500);
			const all = JSON.stringify(await history(id));
			assert.equal(all.includes("AC4 撤回這句"), false, "claude never got it");
			assert.equal(
				await items(page).getByText("AC4 撤回這句").count(),
				0,
				"not in the chat",
			);
		},
	);

	btest(
		"a message claude already read: 撤回 says 撤不回 and the chat keeps it [FOX-13 AC5]",
		async (page) => {
			const id = await create("AC5 起點");
			await openSession(page, id);
			// The fake claude takes it at once but tells only 3 s later.
			await say(page, "LAG 3000 AC5 已讀");
			const mine = pending(page, "AC5 已讀");
			await mine.getByRole("button", { name: "Withdraw" }).click();
			await toast(page)
				.getByText("Cannot withdraw: Claude has already read it")
				.waitFor();
			assert.equal(await mine.count(), 1, "still in the chat");
			assert.equal(
				await mine.getByRole("button", { name: "Withdraw" }).count(),
				0,
			);
			assert.equal(await box(page).inputValue(), "", "nothing came back");
			// Once claude echoes it, it is an ordinary message, shown once.
			await assistantText(page, "echo: AC5 已讀").waitFor();
			await mine.waitFor({ state: "detached" });
			assert.equal(await userBubble(page, "AC5 已讀").count(), 1);
			assert.ok(
				(await users(id)).some((e) =>
					JSON.stringify(e).includes("LAG 3000 AC5 已讀"),
				),
				"claude got it",
			);
		},
	);
});

// ---- FOX-9 ----

describe("chat status line: what claude is doing, for how long, background tasks (FOX-9)", () => {
	const activity = (page: Page) => pane(page).locator(".busy fox-activity");
	const listBg = (page: Page, id: string) =>
		row(page, id).locator(".sub .bg-tasks");
	const paneBg = (page: Page) => pane(page).locator(".busy .bg-tasks");
	/** The status line's text once it matches re; its seconds. */
	async function shown(page: Page, re: RegExp) {
		const text = await waitFor(async () => {
			const n = activity(page);
			if (!(await n.count()) || !(await n.isVisible())) return undefined;
			const t = (await n.textContent()) ?? "";
			return re.test(t) ? t : undefined;
		}, `status line ${re}`);
		const m = /· (?:(\d+)m)?(\d+)s$/.exec(text);
		assert.ok(m, `seconds in ${JSON.stringify(text)}`);
		return Number(m[1] ?? 0) * 60 + Number(m[2]);
	}
	async function send(id: string, text: string) {
		const r = await dev().command("session.send", { sessionId: id, text });
		assert.equal(r.ok, true, r.error ?? "");
	}
	/** Sends text to an open session and waits until its history has `has`. */
	async function sendAndSee(id: string, text: string, has: string) {
		await send(id, text);
		await waitFor(
			async () => JSON.stringify(await history(id)).includes(has),
			has,
		);
	}
	const idle = (id: string) =>
		waitFor(
			async () => (await results(id)).length > 0 && !(await info(id))?.busy,
			"turn over",
			20_000,
		);

	btest(
		"a Bash tool in flight: the status line says 正在跑 Bash and the seconds since it began, ticking each second [FOX-9 AC1]",
		async (page) => {
			const id = await create("#9 AC1");
			await openSession(page, id);
			const n = (await results(id)).length;
			await sendAndSee(id, "TOOLS 1 8000", '"name":"Bash"');
			const first = await shown(page, /^Running Bash · /);
			assert.ok(
				first <= 2,
				`counted from the tool's start, not before: ${first}`,
			);
			const events = (await history(id)).length;
			// 3.2s: the shown count may lag its tick by up to a second.
			await sleep(3200);
			const later = await shown(page, /^Running Bash · /);
			assert.ok(later >= first + 2, `ticks by itself: ${first} → ${later}`);
			assert.equal(
				(await history(id)).length,
				events,
				"no new events meanwhile",
			);
			await waitFor(
				async () => (await results(id)).length > n,
				"result",
				15_000,
			);
			await activity(page).waitFor({ state: "hidden" });
		},
	);

	btest(
		"three tools in flight at once: the status line names the running tool and says 等 3 個 [FOX-9 AC2]",
		async (page) => {
			const id = await create("#9 AC2");
			await openSession(page, id);
			await sendAndSee(id, "TOOLS 3 4000", '"name":"Grep"');
			await shown(page, /^Running Bash \(\+2 more\) · /);
			await idle(id);
		},
	);

	btest(
		"a subagent running its own tool: the status line says 正在跑 Agent, not the subagent's tool [FOX-9 AC3]",
		async (page) => {
			const id = await create("#9 AC3");
			await openSession(page, id);
			await sendAndSee(id, "SUBAGENT 6000", '"subtype":"thinking_tokens"');
			// The subagent's lines keep coming; the count only goes up.
			let last = await shown(page, /^Running Agent · /);
			for (let i = 0; i < 8; i++) {
				await sleep(400);
				const text = (await activity(page).textContent()) ?? "";
				assert.match(text, /^Running Agent · /);
				assert.doesNotMatch(text, /Grep|Thinking|Replying/);
				const now = await shown(page, /^Running Agent · /);
				assert.ok(now >= last, `never back: ${last} → ${now}`);
				last = now;
			}
			assert.ok(last >= 2, `${last}`);
			await idle(id);
		},
	);

	btest(
		"a turn ends with 2 background tasks: list row and chat pane say 背景任務（2）; gone once they finish [FOX-9 AC4]",
		async (page) => {
			const id = await create("#9 AC4");
			await openSession(page, id);
			const n = (await results(id)).length;
			await send(id, "BGTASKS 2 3000");
			await waitFor(async () => (await results(id)).length > n, "result");
			await listBg(page, id)
				.filter({ hasText: /^Background tasks \(2\)$/ })
				.waitFor();
			await paneBg(page)
				.filter({ hasText: /^Background tasks \(2\)$/ })
				.waitFor();
			assert.equal((await info(id))?.busy, false, "the turn is over");
			await listBg(page, id).waitFor({ state: "hidden", timeout: 10_000 });
			await paneBg(page).waitFor({ state: "hidden" });
			await idle(id);
		},
	);

	btest(
		"opening a session mid-tool: the seconds count from the tool's start, not from when the list came [FOX-9 AC5]",
		async (page) => {
			const other = await create("#9 AC5 別的");
			const id = await create("#9 AC5 背景跑工具");
			await openSession(page, other);
			await sendAndSee(id, "TOOLS 1 9000", '"name":"Bash"');
			await sleep(4000);
			await openSession(page, id);
			const first = await shown(page, /^Running Bash · /);
			assert.ok(first >= 3, `from the tool's start: ${first}`);
			await idle(id);
		},
	);

	btest(
		"after a reload mid-turn the seconds go on from the runner's start, not from 0 [FOX-9 AC5]",
		async (page) => {
			const id = await create("#9 AC5");
			await openSession(page, id);
			await sendAndSee(id, "TOOLS 1 9000", '"name":"Bash"');
			await sleep(3200);
			const before = await shown(page, /^Running Bash · /);
			assert.ok(before >= 3, `${before}`);
			await page.reload();
			await chat(page).waitFor();
			await pane(page).waitFor();
			const after = await shown(page, /^Running Bash · /);
			assert.ok(after >= before, `went on: ${before} → ${after}`);
			await idle(id);
		},
	);
});

// ---- FOX-8 ----

describe("session list: status tags, blinking unread rows, manager summary (FOX-8)", () => {
	const READ_KEY = "fox.read";
	/** The row's state tag (a <fox-tag> since FOX-60; the runner's comes first). */
	const tag = (page: Page, id: string) =>
		row(page, id).locator(".sub > fox-tag").nth(1);
	/** The row's unread class: "done", "ask" or "" (not unread). */
	const unread = (page: Page, id: string) =>
		row(page, id).evaluate((e) =>
			e.classList.contains("unread-ask")
				? "ask"
				: e.classList.contains("unread-done")
					? "done"
					: "",
		);
	const untilUnread = (page: Page, id: string, want: string) =>
		waitFor(
			async () => (await unread(page, id)) === want,
			`${id} unread=${want}`,
		);
	/** The tag's text color equals var(name). */
	const tagColorIs = async (page: Page, id: string, name: string) => {
		await tagsReady(page);
		return tag(page, id).evaluate((e, v) => {
			const probe = document.createElement("span");
			probe.style.color = `var(${v})`;
			document.body.append(probe);
			const want = getComputedStyle(probe).color;
			probe.remove();
			return getComputedStyle(e).color === want;
		}, name);
	};
	/** The row's blink tint is var(name): yellow --fresh-tint, orange --ask-tint. */
	const blinkIs = (page: Page, id: string, name: string) =>
		row(page, id).evaluate((e, v) => {
			const c = getComputedStyle(e);
			return (
				c.getPropertyValue("--blink").trim() ===
				getComputedStyle(document.documentElement).getPropertyValue(v).trim()
			);
		}, name);
	/** As if this device opened the page for the first time, then the list loaded. */
	async function freshDevice(page: Page) {
		// Off the app (same origin), so no list load still in flight writes a record back.
		await page.goto("/admin/api/runners");
		await page.evaluate((k) => localStorage.removeItem(k), READ_KEY);
		await page.goto("/admin#/chat");
		await chat(page).waitFor();
		await waitFor(
			() => page.evaluate((k) => localStorage.getItem(k) !== null, READ_KEY),
			"the read record seeded",
		);
	}
	// A string: tsx would wrap a function's inner arrows in its __name helper.
	const setHidden = (page: Page, hidden: boolean) =>
		page.evaluate(
			hidden
				? `Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
					document.dispatchEvent(new Event("visibilitychange"));`
				: `delete document.visibilityState;
					document.dispatchEvent(new Event("visibilitychange"));`,
		);
	async function askOf(id: string) {
		const ev = await waitFor(
			async () =>
				(await history(id))
					.filter((e) => e.type === "control_request")
					.at(-1) as { request_id: string } | undefined,
			"a control_request",
		);
		return ev.request_id;
	}
	async function answer(id: string) {
		const requestId = await askOf(id);
		const r = await dev().command("session.answer", {
			sessionId: id,
			requestId,
			decision: "deny",
			message: "skip",
		});
		assert.equal(r.ok, true, r.error ?? "");
	}
	const metaPath = (id: string) =>
		join(paths.stateDir, "sessions", id, "meta.json");
	async function patchMeta(id: string, patch: Record<string, unknown>) {
		const m = JSON.parse(await readFile(metaPath(id), "utf8"));
		await writeFile(metaPath(id), JSON.stringify({ ...m, ...patch }));
	}

	btest(
		"a session whose claude is still there after its result is tagged a gray 等你說話, not 執行中 [FOX-8 AC1]",
		async (page) => {
			const id = await create("#8 等你說話");
			assert.equal((await info(id))?.running, true, "claude still there");
			await freshDevice(page);
			await tag(page, id)
				.filter({ hasText: /^Idle$/ })
				.waitFor();
			assert.doesNotMatch((await row(page, id).textContent()) ?? "", /Running/);
			assert.equal(await tagColorIs(page, id, "--muted"), true, "gray");
		},
	);

	btest(
		"a turn in flight is a blue 執行中; a pending can_use_tool request is an orange 等你回答 [FOX-8 AC2]",
		async (page) => {
			await freshDevice(page);
			const busy = await create("SLEEP 4000", { wait: false });
			await tag(page, busy)
				.filter({ hasText: /^Running$/ })
				.waitFor();
			assert.equal(await tagColorIs(page, busy, "--run"), true, "blue");
			const ask = await create("ASK", { wait: false });
			await tag(page, ask)
				.filter({ hasText: /^Needs answer$/ })
				.waitFor();
			assert.equal(await tagColorIs(page, ask, "--ask"), true, "orange");
			// Its result arrives: the list updates by itself.
			await tag(page, busy)
				.filter({ hasText: /^Idle$/ })
				.waitFor({ timeout: 10_000 });
			await answer(ask);
			await tag(page, ask)
				.filter({ hasText: /^Idle$/ })
				.waitFor();
		},
	);

	btest(
		"a turn that ends while not selected blinks yellow; selecting it with the page visible stops it, also after a reload [FOX-8 AC3]",
		async (page) => {
			const here = await create("#8 AC3 選著的");
			await freshDevice(page);
			await openSession(page, here);
			const a = await create("#8 AC3 背景跑完");
			const b = await create("#8 AC3 也跑完");
			await untilUnread(page, a, "done");
			await untilUnread(page, b, "done");
			assert.equal(
				await row(page, a).evaluate((e) => getComputedStyle(e).animationName),
				"fox-unread",
			);
			assert.equal(await blinkIs(page, a, "--fresh-tint"), true, "yellow");
			assert.equal(
				await row(page, a).evaluate(
					(e) => getComputedStyle(e).animationDuration,
				),
				"1.6s",
			);
			await openSession(page, a);
			await untilUnread(page, a, "");
			await page.reload();
			await chat(page).waitFor();
			await untilUnread(page, b, "done");
			assert.equal(await unread(page, a), "", "still read after a reload");
		},
	);

	btest(
		"a question not seen yet blinks orange, over the yellow; after seeing it, a new request blinks again [FOX-8 AC4]",
		async (page) => {
			const here = await create("#8 AC4 選著的");
			await freshDevice(page);
			await openSession(page, here);
			const id = await create("#8 AC4 先跑完");
			await untilUnread(page, id, "done");
			// A result not seen yet and a question: the question wins.
			assert.equal(
				(await dev().command("session.send", { sessionId: id, text: "ASK" }))
					.ok,
				true,
			);
			await untilUnread(page, id, "ask");
			assert.equal(
				await row(page, id).evaluate((e) => getComputedStyle(e).animationName),
				"fox-unread",
			);
			assert.equal(await blinkIs(page, id, "--ask-tint"), true, "orange");
			await openSession(page, id);
			await untilUnread(page, id, "");
			await openSession(page, here);
			await answer(id);
			await waitFor(async () => !(await info(id))?.busy, "answered turn done");
			await waitFor(
				async () =>
					(await dev().command("session.send", { sessionId: id, text: "ASK" }))
						.ok,
				"second ASK sent",
			);
			await untilUnread(page, id, "ask");
			assert.notEqual((await info(id))?.askId, undefined);
			await answer(id);
		},
	);

	btest(
		"selected but the page in the background: a finished turn stays unread until the page shows again [FOX-8 AC5]",
		async (page) => {
			const id = await create("#8 AC5 選著");
			await freshDevice(page);
			await openSession(page, id);
			await setHidden(page, true);
			try {
				const n = (await results(id)).length;
				assert.equal(
					(
						await dev().command("session.send", {
							sessionId: id,
							text: "背景跑完",
						})
					).ok,
					true,
				);
				await waitFor(async () => (await results(id)).length > n, "result");
				await untilUnread(page, id, "done");
			} finally {
				await setHidden(page, false);
			}
			await untilUnread(page, id, "");
		},
	);

	btest(
		"a device with no read record: on first open no existing session blinks [FOX-8 AC6]",
		async (page) => {
			const ids = [await create("#8 AC6 一"), await create("#8 AC6 二")];
			// Finished before this device's first open, as far as the runner knows.
			for (const id of ids)
				await waitFor(async () => (await info(id))?.doneAt, "doneAt");
			await freshDevice(page);
			await chat(page).locator("button.session").first().waitFor();
			assert.equal(
				await chat(page)
					.locator("button.session.unread-done, button.session.unread-ask")
					.count(),
				0,
			);
			assert.equal(await page.title(), "Quick Brown Fox");
		},
	);

	btest(
		"prefers-reduced-motion: reduce makes an unread row a still background, no animation [FOX-8 AC8]",
		async (page) => {
			const here = await create("#8 AC8 選著的");
			await freshDevice(page);
			await openSession(page, here);
			await page.emulateMedia({ reducedMotion: "reduce" });
			try {
				const id = await create("#8 AC8 背景跑完");
				await untilUnread(page, id, "done");
				const st = await row(page, id).evaluate((e) => {
					const c = getComputedStyle(e);
					return { anim: c.animationName, bg: c.backgroundColor };
				});
				assert.equal(st.anim, "none");
				assert.notEqual(st.bg, "rgba(0, 0, 0, 0)");
				const plain = await row(page, here).evaluate(
					(e) => getComputedStyle(e).backgroundColor,
				);
				assert.notEqual(st.bg, plain, "not the plain row color");
			} finally {
				await page.emulateMedia({ reducedMotion: null });
			}
		},
	);

	btest(
		"a manager with 1 waiting, 2 busy and 0 unread workers shows 「1 等回答・2 跑中」 [FOX-8 AC9]",
		async (page) => {
			// Real workers have their questions answered by the runner, so these
			// are plain sessions given the manager as parent on disk.
			const mgr = await create("#8 AC9 manager");
			await patchMeta(mgr, { manager: { repoDir: repo } });
			const asking = await create("ASK", { wait: false });
			const b1 = await create("SLEEP 6000", { wait: false });
			const b2 = await create("SLEEP 6000", { wait: false });
			await waitFor(async () => (await info(asking))?.waiting, "asking");
			await waitFor(
				async () => (await info(b1))?.busy && (await info(b2))?.busy,
				"busy",
			);
			for (const w of [asking, b1, b2]) await patchMeta(w, { parent: mgr });
			await freshDevice(page);
			const summary = row(page, mgr).locator(".summary");
			await summary.filter({ hasText: /^1 waiting · 2 running$/ }).waitFor();
			assert.equal(await unread(page, asking), "");
			// Done: none busy, the asking one still waits.
			await waitFor(
				async () => !(await info(b1))?.busy && !(await info(b2))?.busy,
				"turns done",
				15_000,
			);
			await summary.filter({ hasText: /^1 waiting · 2 unread$/ }).waitFor();
			await answer(asking);
		},
	);

	btest(
		"2 unread sessions: the page title is 「(2) Quick Brown Fox」; after seeing both it is 「Quick Brown Fox」 again [FOX-8 AC10]",
		async (page) => {
			const here = await create("#8 AC10 選著的");
			await freshDevice(page);
			await openSession(page, here);
			assert.equal(await page.title(), "Quick Brown Fox");
			const a = await create("#8 AC10 一");
			const b = await create("#8 AC10 二");
			await untilUnread(page, a, "done");
			await untilUnread(page, b, "done");
			await waitFor(
				async () => (await page.title()) === "(2) Quick Brown Fox",
				"(2)",
			);
			await openSession(page, a);
			await waitFor(
				async () => (await page.title()) === "(1) Quick Brown Fox",
				"(1)",
			);
			await openSession(page, b);
			await waitFor(
				async () => (await page.title()) === "Quick Brown Fox",
				"none",
			);
		},
	);

	// Last in the file: it replaces the runner.
	btest(
		"after a runner restart a finished session's doneAt is unchanged and a read one does not blink again [FOX-8 AC7]",
		async (page) => {
			const here = await create("#8 AC7 選著的");
			await freshDevice(page);
			await openSession(page, here);
			const seen = await create("#8 AC7 看過");
			const unseen = await create("#8 AC7 沒看");
			await untilUnread(page, seen, "done");
			await openSession(page, seen);
			await untilUnread(page, seen, "");
			const before = await info(seen);
			assert.ok(before?.doneAt, "doneAt given");
			await runner?.stop();
			await waitFor(() => !dev().isOnline("nova"), "runner gone", 15_000);
			runner = makeRunner();
			await runner.start();
			await waitFor(() => dev().isOnline("nova"), "runner back", 15_000);
			const after = await info(seen);
			assert.equal(after?.running, false, "restart ended claude");
			assert.equal(after?.doneAt, before.doneAt);
			await page.reload();
			await chat(page).waitFor();
			// Ended by the restart, neither blinks (FOX-93); the marks still say
			// which turn was seen, for when they are resumed.
			await tag(page, unseen)
				.filter({ hasText: /^Ended$/ })
				.waitFor();
			assert.equal(await unread(page, unseen), "");
			assert.equal(await unread(page, seen), "");
			const marks = await page.evaluate(
				(k) => JSON.parse(localStorage.getItem(k) ?? "{}"),
				READ_KEY,
			);
			assert.equal(marks[seen]?.doneAt, before.doneAt);
			const unseenDone = (await info(unseen))?.doneAt ?? "";
			assert.ok(
				unseenDone > (marks[unseen]?.doneAt ?? ""),
				"unseen not marked",
			);
		},
	);
});

// ---- FOX-11 ----

describe("Edit / Write tool calls as diffs in Chromium (FOX-11)", () => {
	const tooljson = (t: unknown) => `TOOLJSON ${JSON.stringify(t)}`;
	/** A session that ran one tool call (fake TOOLJSON), open; its tool item. */
	async function toolItem(page: Page, t: unknown): Promise<Locator> {
		const id = await create(tooljson(t));
		await openSession(page, id);
		const d = items(page).locator("details.tool").last();
		await d.waitFor();
		return d;
	}
	/** Each diff row as [kind, old line no, new line no, sign + text]. */
	const rows = (d: Locator) =>
		d
			.locator("fox-diff .diff-line")
			.evaluateAll((ls) =>
				ls.map((l) => [
					l.classList.contains("add")
						? "+"
						: l.classList.contains("del")
							? "-"
							: " ",
					l.querySelector(".ln-old")?.textContent ?? "",
					l.querySelector(".ln-new")?.textContent ?? "",
					l.querySelector(".diff-code")?.textContent ?? "",
				]),
			);
	const path = "/w/src/app.ts";

	const editOk = (file = path) => ({
		name: "Edit",
		input: {
			file_path: path,
			old_string: "const a = 1;",
			new_string: "const a = 2;\nconst b = 3;",
		},
		result: `The file ${path} has been updated successfully.`,
		toolUseResult: {
			filePath: file,
			oldString: "const a = 1;",
			newString: "const a = 2;\nconst b = 3;",
			originalFile: "…",
			structuredPatch: [
				{
					oldStart: 41,
					oldLines: 3,
					newStart: 41,
					newLines: 4,
					lines: [
						" // before",
						"-const a = 1;",
						"+const a = 2;",
						"+const b = 3;",
						" // after",
					],
				},
			],
		},
	});

	btest(
		"a successful Edit shows the file path and a diff with the patch's real line numbers, open by default [FOX-11 AC1]",
		async (page) => {
			const d = await toolItem(page, editOk());
			assert.equal(await d.getAttribute("open"), "", "open by default");
			assert.equal(await d.locator("fox-diff .diff-path").textContent(), path);
			assert.equal(await d.locator("fox-diff .diff-unapplied").count(), 0);
			assert.deepEqual(await rows(d), [
				[" ", "41", "41", "// before"],
				["-", "42", "", "const a = 1;"],
				["+", "", "42", "const a = 2;"],
				["+", "", "43", "const b = 3;"],
				[" ", "43", "44", "// after"],
			]);
			// A .ts file is coloured: the keyword is its own span.
			assert.ok(
				(
					await d.locator("fox-diff .diff-code .tok-kw").allTextContents()
				).includes("const"),
			);
			// No JSON dump of the input, no 「updated successfully」 text.
			assert.equal(await d.locator("pre").count(), 0);
			// Other tools stay closed.
			const bash = await toolItem(page, {
				name: "Bash",
				input: { command: "ls" },
				result: "a",
			});
			assert.equal(await bash.getAttribute("open"), null);
			assert.equal(await bash.locator("fox-diff").count(), 0);
		},
	);

	btest(
		"a patch for another path is not used: the Edit shows its input, without line numbers [FOX-11 AC1]",
		async (page) => {
			const d = await toolItem(page, editOk("/elsewhere/x.ts"));
			assert.deepEqual(await rows(d), [
				["-", "", "", "const a = 1;"],
				["+", "", "", "const a = 2;"],
				["+", "", "", "const b = 3;"],
			]);
			assert.equal(await d.locator("fox-diff .diff-unapplied").count(), 0);
		},
	);

	btest(
		"an Edit whose result comes while the chat is open swaps in the patch in place; an error only adds 未套用 [FOX-11 AC1]",
		async (page) => {
			const id = await create("hi");
			await openSession(page, id);
			const send = async (t: unknown) => {
				await box(page).fill(tooljson(t));
				await box(page).press("Control+Enter");
			};
			// The guess from the input first, without line numbers…
			await send({ ...editOk(), delayMs: 1500 });
			const d = items(page).locator("details.tool").last();
			await waitFor(
				async () => (await d.locator("fox-diff .diff-line").count()) === 3,
				"input rows",
			);
			assert.equal(
				await d.locator("fox-diff .ln-old").first().textContent(),
				"",
			);
			await d.locator("fox-diff").evaluate((e) => {
				(e as unknown as { mark: number }).mark = 1;
			});
			// …then the real patch, drawn in the same element.
			await waitFor(
				async () =>
					(await d.locator("fox-diff .ln-old").first().textContent()) === "41",
				"patch rows",
			);
			assert.equal(
				await d
					.locator("fox-diff")
					.evaluate((e) => (e as unknown as { mark?: number }).mark),
				1,
			);
			assert.equal(await d.getAttribute("open"), "");
			// A failed one only gains 未套用; its rows stay the same nodes.
			const many = Array.from({ length: 80 }, (_, i) => `n${i}`).join("\n");
			await send({
				name: "Edit",
				input: { file_path: path, old_string: "x", new_string: many },
				result:
					"<tool_use_error>String to replace not found in file.</tool_use_error>",
				isError: true,
				toolUseResult: "Error: String to replace not found in file.",
				delayMs: 1500,
			});
			const e = items(page).locator("details.tool").last();
			await waitFor(
				async () => (await e.locator("fox-diff .diff-line").count()) === 80,
				"input rows",
			);
			await e.locator("fox-diff .diff-body").evaluate((b) => {
				(b as unknown as { mark: number }).mark = 2;
			});
			await waitFor(
				async () => (await e.locator("fox-diff .diff-unapplied").count()) === 1,
				"Not applied",
			);
			assert.equal(
				await e
					.locator("fox-diff .diff-body")
					.evaluate((b) => (b as unknown as { mark?: number }).mark),
				2,
			);
		},
	);

	btest(
		"a Write that creates a file shows all of its content as added lines [FOX-11 AC2]",
		async (page) => {
			const content = "# Title\n\nline two\n";
			const d = await toolItem(page, {
				name: "Write",
				input: { file_path: "/w/README.md", content },
				result: "File created successfully at: /w/README.md",
				toolUseResult: {
					type: "create",
					filePath: "/w/README.md",
					content,
					structuredPatch: [],
				},
			});
			assert.equal(await d.getAttribute("open"), "");
			assert.equal(
				await d.locator("fox-diff .diff-path").textContent(),
				"/w/README.md",
			);
			assert.deepEqual(await rows(d), [
				["+", "", "1", "# Title"],
				["+", "", "2", ""],
				["+", "", "3", "line two"],
			]);
		},
	);

	btest(
		"a failed Edit shows old_string as removed and new_string as added, marked 未套用 [FOX-11 AC3]",
		async (page) => {
			const d = await toolItem(page, {
				name: "Edit",
				input: {
					file_path: path,
					old_string: "x = 1\ny = 2",
					new_string: "x = 3",
				},
				result:
					"<tool_use_error>String to replace not found in file.</tool_use_error>",
				isError: true,
				toolUseResult: "Error: String to replace not found in file.",
			});
			assert.equal(await d.getAttribute("open"), "");
			assert.equal(
				await d.locator("fox-diff .diff-unapplied").textContent(),
				"Not applied",
			);
			assert.deepEqual(await rows(d), [
				["-", "", "", "x = 1"],
				["-", "", "", "y = 2"],
				["+", "", "", "x = 3"],
			]);
			// The error text still shows.
			assert.match((await d.locator("pre").textContent()) ?? "", /not found/);
		},
	);

	btest(
		"a long diff folds past the limit and unfolds on a click [FOX-11 AC4]",
		async (page) => {
			const n = 500;
			const content = Array.from({ length: n }, (_, i) => `line ${i + 1}`).join(
				"\n",
			);
			const d = await toolItem(page, {
				name: "Write",
				input: { file_path: "/w/big.txt", content },
				result: "File created successfully at: /w/big.txt",
				toolUseResult: {
					type: "create",
					filePath: "/w/big.txt",
					content,
					structuredPatch: [],
				},
			});
			const shown = await d.locator("fox-diff .diff-line").count();
			assert.ok(shown > 0 && shown < n, `folded (${shown} of ${n})`);
			const more = d.locator("fox-diff button.diff-more");
			assert.match(
				(await more.textContent()) ?? "",
				new RegExp(`${n - shown}`),
			);
			await more.click();
			assert.equal(await d.locator("fox-diff .diff-line").count(), n);
			assert.equal(await more.count(), 0);
			const last = (await rows(d)).at(-1);
			assert.deepEqual(last, ["+", "", String(n), `line ${n}`]);
		},
	);

	btest(
		"colouring by extension: JSON, sh and SQL tokens; an unknown extension stays plain (#11)",
		async (page) => {
			/** [class, text] of each coloured span in the diff's one line. */
			const toks = async (file: string, line: string) => {
				const d = await toolItem(page, {
					name: "Write",
					input: { file_path: file, content: line },
					result: "ok",
					toolUseResult: {
						type: "create",
						filePath: file,
						content: line,
						structuredPatch: [],
					},
				});
				const code = d.locator("fox-diff .diff-code").first();
				assert.equal(await code.textContent(), line);
				return code
					.locator("span")
					.evaluateAll((ss) => ss.map((x) => [x.className, x.textContent]));
			};
			assert.deepEqual(await toks("/w/p.json", '"a": 1, "b": true'), [
				["tok-str", '"a"'],
				["tok-num", "1"],
				["tok-str", '"b"'],
				["tok-kw", "true"],
			]);
			assert.deepEqual(await toks("/w/x.sh", "echo $#a 'b\\' # c"), [
				["tok-str", "'b\\'"],
				["tok-com", "# c"],
			]);
			assert.deepEqual(await toks("/w/q.sql", "SELECT 1 FROM t"), [
				["tok-kw", "SELECT"],
				["tok-num", "1"],
				["tok-kw", "FROM"],
			]);
			assert.deepEqual(await toks("/w/notes.xyz", 'const "s" 1'), []);
		},
	);

	btest(
		"unfolding with the keyboard keeps the focus inside the diff (#11)",
		async (page) => {
			const content = Array.from({ length: 200 }, (_, i) => `l${i}`).join("\n");
			const d = await toolItem(page, {
				name: "Write",
				input: { file_path: "/w/f.txt", content },
				result: "ok",
				toolUseResult: {
					type: "create",
					filePath: "/w/f.txt",
					content,
					structuredPatch: [],
				},
			});
			await d.locator("fox-diff button.diff-more").focus();
			const top = await items(page).evaluate((e) => e.scrollTop);
			await page.keyboard.press("Enter");
			assert.equal(
				await items(page).evaluate((e) => e.scrollTop),
				top,
				"unfolding does not scroll the chat",
			);
			assert.equal(await d.locator("fox-diff .diff-line").count(), 200);
			assert.equal(
				await d
					.locator("fox-diff")
					.evaluate((e) => e.contains(document.activeElement)),
				true,
			);
			assert.equal(
				await d.locator("fox-diff .diff-gap").count(),
				0,
				"no gap inside one hunk",
			);
		},
	);

	btest(
		"<script> and other markup in a diff is text, never an element [FOX-11 AC5]",
		async (page) => {
			const evil =
				'<script>window.__pwned=1</script><img src=x onerror="window.__pwned=2">';
			const file = "/w/<b>x</b>.html";
			const d = await toolItem(page, {
				name: "Edit",
				input: { file_path: file, old_string: "<i>old</i>", new_string: evil },
				result: "ok",
				toolUseResult: {
					filePath: file,
					structuredPatch: [
						{
							oldStart: 7,
							oldLines: 1,
							newStart: 7,
							newLines: 1,
							lines: ["-<i>old</i>", `+${evil}`],
						},
					],
				},
			});
			const seen = await tags(d.locator("fox-diff"));
			for (const t of ["SCRIPT", "IMG", "B", "I"])
				assert.ok(!seen.includes(t), `no <${t.toLowerCase()}>`);
			assert.equal(await d.locator("fox-diff .diff-path").textContent(), file);
			assert.deepEqual(await rows(d), [
				["-", "7", "", "<i>old</i>"],
				["+", "", "7", evil],
			]);
			assert.equal(
				await page.evaluate(
					() => (window as unknown as { __pwned?: number }).__pwned,
				),
				undefined,
			);
		},
	);
});

describe("images in the chat: paste or pick, thumbnails, Read images (FOX-15)", () => {
	const toast = (page: Page) => chat(page).locator("fox-toast .text");
	const sendButton = (page: Page) =>
		pane(page).locator(".composer button.send");
	const attached = (page: Page) =>
		pane(page).locator(".composer fox-attach img.thumb");
	const fileInput = (page: Page) =>
		pane(page).locator('.composer fox-attach input[type="file"]');
	const tiny = png(0);
	/** claude's reply whose whole text matches `re`. */
	const echoed = (page: Page, re: RegExp) =>
		items(page).locator(".msg.assistant").filter({ hasText: re });
	/** Paste `files` into the chat box the way a browser does (a ClipboardEvent). */
	async function paste(
		page: Page,
		files: { name: string; type: string; b64: string }[],
	) {
		await box(page).evaluate((ta, list) => {
			const dt = new DataTransfer();
			for (const f of list)
				dt.items.add(
					new File(
						[Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0))],
						f.name,
						{ type: f.type },
					),
				);
			ta.dispatchEvent(
				new ClipboardEvent("paste", {
					clipboardData: dt,
					bubbles: true,
					cancelable: true,
				}),
			);
		}, files);
	}
	const shot = {
		name: "shot.png",
		type: "image/png",
		b64: tiny.toString("base64"),
	};
	/** The user lines claude echoed (what it got on stdin). */
	const replays = users;
	const contentOf = (e: Record<string, unknown>) =>
		(e.message as { content: { type: string; text?: string }[] }).content;
	/** A loaded <img>: the data: URI decoded to a picture. */
	const loaded = (l: Locator) =>
		l.evaluate(
			(i) =>
				(i as HTMLImageElement).complete &&
				(i as HTMLImageElement).naturalWidth > 0,
		);

	btest(
		"a pasted screenshot goes to claude with the text, claude sees it, and my message shows its thumbnail, also after a reload; a click shows it big [FOX-15 AC1]",
		async (page) => {
			const id = await create("AC1 圖片起點");
			await openSession(page, id);
			await paste(page, [shot]);
			await attached(page).waitFor();
			await box(page).fill("看這張截圖");
			await sendButton(page).click();
			// claude got the image block: the fake names its type and size;
			// the page sent it as a WebP (FOX-159).
			await echoed(page, /echo: 看這張截圖 \[圖：image\/webp \d+B\]/).waitFor();
			const r = await replays(id);
			assert.deepEqual(
				contentOf(r.at(-1) as Record<string, unknown>).map((c) => c.type),
				["text", "image"],
				"stdin content is [text, image]",
			);
			assert.equal(await attached(page).count(), 0, "the box lets go of it");
			const bubble = items(page)
				.locator(".msg.user:not(.pending)")
				.filter({ hasText: "看這張截圖" });
			const thumb = bubble.locator("fox-thumbs img.thumb");
			await thumb.waitFor();
			assert.match(
				(await thumb.getAttribute("src")) ?? "",
				/^data:image\/webp;base64,UklGR/,
			);
			assert.ok(await loaded(thumb), "the thumbnail decodes");
			await thumb.click();
			const big = page.locator("dialog.lightbox[open] img");
			await big.waitFor();
			assert.ok(await loaded(big));
			await page.keyboard.press("Escape");
			await page
				.locator("dialog.lightbox[open]")
				.waitFor({ state: "detached" });
			// From history: the thumbnail is the transcript's, not this page's memory.
			await page.reload();
			await page.locator("nav.tabs").waitFor({ state: "visible" });
			await openSession(page, id);
			await items(page)
				.locator(".msg.user")
				.filter({ hasText: "看這張截圖" })
				.locator("fox-thumbs img.thumb")
				.waitFor();
		},
	);

	btest(
		"two real-sized screenshots (400 KB each, over the 200 KB line cap) reach claude and show as thumbnails, also after a reload [FOX-15 AC1]",
		async (page) => {
			const id = await create("AC1 大圖起點");
			await openSession(page, id);
			// Noise, so each is still over 200 KB as the page's WebP (FOX-159).
			const big = noisyPng(700, 700, 256);
			for (const n of [1, 2]) {
				await fileInput(page).setInputFiles({
					name: `big${n}.png`,
					mimeType: "image/png",
					buffer: big,
				});
				await attached(page).waitFor();
				await box(page).fill(`大圖 ${n}`);
				await sendButton(page).click();
				const tag = await echoed(
					page,
					new RegExp(`echo: 大圖 ${n} \\[圖：image/webp \\d+B\\]`),
				).textContent();
				const bytes = Number(/image\/webp (\d+)B\]/.exec(tag ?? "")?.[1]);
				assert.ok(bytes > 200 * 1024, `image ${n}: ${bytes} B, over 200 KB`);
			}
			const shown = async () => {
				for (const n of [1, 2]) {
					const bubble = items(page)
						.locator(".msg.user:not(.pending)")
						.filter({ hasText: `大圖 ${n}` });
					await bubble.locator("fox-thumbs img.thumb").waitFor();
					assert.ok(await loaded(bubble.locator("img.thumb")));
				}
				assert.equal(await items(page).locator(".thumb-omitted").count(), 0);
				assert.equal(await items(page).locator(".msg.user.pending").count(), 0);
			};
			await shown();
			// History: each big event comes in its own page of the transcript.
			await page.reload();
			await page.locator("nav.tabs").waitFor({ state: "visible" });
			await openSession(page, id);
			await shown();
		},
	);

	btest(
		"an image with no text is sent as it is: only an image block, and a bubble with just the thumbnail [FOX-15 AC2]",
		async (page) => {
			const id = await create("AC2 起點");
			await openSession(page, id);
			await fileInput(page).setInputFiles({
				name: "only.png",
				mimeType: "image/png",
				buffer: tiny,
			});
			await attached(page).waitFor();
			assert.equal(await box(page).inputValue(), "");
			assert.equal(await sendButton(page).isDisabled(), false);
			await sendButton(page).click();
			await echoed(page, /\[圖：image\/webp \d+B\]/).waitFor();
			const r = await replays(id);
			assert.deepEqual(
				contentOf(r.at(-1) as Record<string, unknown>).map((c) => c.type),
				["image"],
				"no empty text block",
			);
			await items(page)
				.locator(".msg.user:not(.pending) fox-thumbs img.thumb")
				.last()
				.waitFor();
		},
	);

	btest(
		"an image over the limit or whose header does not match its type is refused with the reason, in the page and by the runner [FOX-15 AC3]",
		async (page) => {
			const id = await create("AC3 起點");
			await openSession(page, id);
			// Over 512 KB, also as the page's WebP (FOX-159: pure noise).
			await fileInput(page).setInputFiles({
				name: "huge.png",
				mimeType: "image/png",
				buffer: noisyPng(1568, 1568, 256),
			});
			await toast(page)
				.filter({ hasText: /Images too large.*512 KB/ })
				.waitFor();
			assert.equal(await attached(page).count(), 0);
			// JPEG bytes named .png.
			const jpeg = Buffer.from(
				"ffd8ffe000104a46494600010100000100010000ffd9",
				"hex",
			);
			await fileInput(page).setInputFiles({
				name: "fake.png",
				mimeType: "image/png",
				buffer: jpeg,
			});
			await toast(page)
				.filter({ hasText: /File header does not match the type/ })
				.waitFor();
			assert.equal(await attached(page).count(), 0);
			// A good image next: the old reason goes.
			await fileInput(page).setInputFiles({
				name: "ok.png",
				mimeType: "image/png",
				buffer: tiny,
			});
			await attached(page).waitFor();
			await toast(page).waitFor({ state: "hidden" });
			await attached(page).locator("xpath=..").locator("button.remove").click();
			// The runner checks too: a device that skips the page's check.
			const before = (await results(id)).length;
			await assert.rejects(
				dev().request("session.send", {
					sessionId: id,
					text: "偷渡",
					images: [{ mediaType: "image/png", data: jpeg.toString("base64") }],
				}),
				/File header does not match the type/,
			);
			await assert.rejects(
				dev().request("session.send", {
					sessionId: id,
					text: "太大",
					images: [
						{
							mediaType: "image/png",
							data: png(600 * 1024).toString("base64"),
						},
					],
				}),
				/Images too large/,
			);
			await assert.rejects(
				dev().request("session.send", {
					sessionId: id,
					text: "",
					images: [
						{ mediaType: "image/svg+xml", data: tiny.toString("base64") },
					],
				}),
				/Unsupported image type/,
			);
			await sleep(300);
			assert.equal(
				(await results(id)).length,
				before,
				"nothing reached claude",
			);
		},
	);

	btest(
		"a / message with an image: 送出 is greyed out, and the runner refuses it [FOX-15 AC4]",
		async (page) => {
			const id = await create("AC4 起點");
			await openSession(page, id);
			await paste(page, [shot]);
			await attached(page).waitFor();
			await box(page).fill("/compact");
			await page.keyboard.press("Escape");
			await waitFor(
				async () => sendButton(page).isDisabled(),
				"send greyed out",
			);
			assert.match(
				(await sendButton(page).getAttribute("title")) ?? "",
				/slash/,
			);
			// Without the image it can go again.
			await attached(page).locator("xpath=..").locator("button.remove").click();
			await waitFor(
				async () => !(await sendButton(page).isDisabled()),
				"send back",
			);
			await box(page).fill("");
			await assert.rejects(
				dev().request("session.send", {
					sessionId: id,
					text: "  /compact",
					images: [{ mediaType: "image/png", data: tiny.toString("base64") }],
				}),
				/slash/,
			);
		},
	);

	btest(
		"a Read of an image shows the thumbnail in its tool item; one too big for the chat says 圖片已省略 [FOX-15 AC5]",
		async (page) => {
			const id = await create("READIMG 0");
			await openSession(page, id);
			const d = items(page)
				.locator("details.tool")
				.filter({ hasText: "/w/shot.png" })
				.last();
			const thumb = d.locator("fox-thumbs img.thumb");
			await thumb.waitFor({ state: "visible" });
			assert.ok(await loaded(thumb));
			assert.equal(await d.getByText("(no output)").count(), 0);
			// Bigger than one stdout line may be (200 KB), still shown.
			await box(page).fill("READIMG 300000");
			await sendButton(page).click();
			await waitFor(
				async () =>
					(await items(page)
						.locator("details.tool fox-thumbs img.thumb")
						.count()) === 2,
				"the 300 KB one shows",
			);
			// Too big for one chat event: 已省略.
			await box(page).fill("READIMG 1000000");
			await sendButton(page).click();
			await items(page)
				.locator("details.tool fox-thumbs .thumb-omitted")
				.filter({ hasText: "Image left out" })
				.waitFor({ state: "visible" });
		},
	);

	btest(
		"while claude waits on a question, no image can be attached",
		async (page) => {
			const id = await create("ASK", { wait: false });
			await waitFor(
				async () =>
					(await history(id)).some((e) => e.type === "control_request"),
				"the question asked",
			);
			await openSession(page, id);
			await waitFor(
				async () =>
					pane(page).locator(".composer fox-attach button.attach").isDisabled(),
				"attach disabled",
			);
			await paste(page, [shot]);
			await sleep(200);
			assert.equal(await attached(page).count(), 0);
			await dev().request("session.interrupt", { sessionId: id });
		},
	);
});

// ---- FOX-60 ----

describe("<fox-tag> in the 對話 tab (FOX-60)", () => {
	/** The row's tags: runner first, then the state. */
	const rowTags = (page: Page, id: string) =>
		row(page, id).locator(".sub > fox-tag");
	const headRunner = (page: Page) => pane(page).locator(".chat-head > fox-tag");

	btest(
		"the session list's runner and state tags and the open session's runner tag are <fox-tag>s with an open shadow root; no .tag, .badge or .runner-tag in the document [FOX-60 AC1]",
		async (page) => {
			const id = await create("#60 AC1");
			await openSession(page, id);
			await tagsReady(page);
			const tags = [
				rowTags(page, id).nth(0),
				rowTags(page, id).nth(1),
				headRunner(page),
			];
			for (const l of tags) {
				const t = await tagLook(l);
				assert.equal(t.name, "fox-tag");
				assert.equal(t.mode, "open");
			}
			assert.equal(await oldTagCount(page), 0);
		},
	);

	btest(
		"the runner tag keeps 「NOVA」 in --muted with a --line border; each session state keeps its text, colour and border colour (執行中 --run, 等你回答 --ask, the rest --muted) [FOX-60 AC2]",
		async (page) => {
			const id = await create("#60 AC2");
			await openSession(page, id);
			await rowTags(page, id)
				.nth(1)
				.filter({ hasText: /^Idle$/ })
				.waitFor();
			await tagsReady(page);
			const muted = await colorOf(page, "--muted");
			const line = await colorOf(page, "--line");
			for (const l of [rowTags(page, id).nth(0), headRunner(page)]) {
				const r = await tagLook(l);
				assert.deepEqual([r.text, r.color, r.border], ["NOVA", muted, line]);
			}
			const idle = await tagLook(rowTags(page, id).nth(1));
			assert.deepEqual(
				[idle.text, idle.color, idle.border],
				["Idle", muted, muted],
			);
			// Every state, through the list's own state → tag code, in a row's sub line.
			const states = await row(page, id).evaluate(async (r) => {
				const src = (
					document.querySelector("script[type=module]") as HTMLScriptElement
				).src;
				const mod = await import(src.replace(/app\.js$/, "session-list.js"));
				const unread = await import(src.replace(/app\.js$/, "unread.js"));
				const sub = r.querySelector(".sub") as HTMLElement;
				const out: Record<string, string[]> = {};
				for (const st of Object.keys(unread.STATE_LABELS)) {
					const t = mod.stateTag(st) as HTMLElement;
					sub.append(t);
					const link = t.shadowRoot?.querySelector("link");
					if (link && !link.sheet)
						await new Promise((ok) =>
							link.addEventListener("load", ok, { once: true }),
						);
					const s = getComputedStyle(t);
					out[st] = [t.textContent ?? "", s.color, s.borderTopColor];
					t.remove();
				}
				return out;
			});
			const run = await colorOf(page, "--run");
			const ask = await colorOf(page, "--ask");
			assert.deepEqual(states, {
				setup: ["Setting up", muted, muted],
				waiting: ["Needs answer", ask, ask],
				busy: ["Running", run, run],
				idle: ["Idle", muted, muted],
				ended: ["Ended", muted, muted],
			});
		},
	);

	btest(
		"a runner tag with no text takes no room and is not shown; with text it shows, emptied it goes again [FOX-60 AC4]",
		async (page) => {
			const id = await create("#60 AC4");
			await openSession(page, id);
			await tagsReady(page);
			const runner = rowTags(page, id).nth(0);
			const shown = await tagLook(runner);
			assert.notEqual(shown.display, "none");
			assert.ok(shown.width > 0);
			// An empty runner tag, as the list makes one for a session no runner named yet.
			const probe = await row(page, id).evaluate(async (r) => {
				const t = document.createElement("fox-tag");
				t.setAttribute("tone", "muted");
				t.setAttribute("faint", "");
				r.querySelector(".sub")?.prepend(t);
				const link = t.shadowRoot?.querySelector("link");
				if (link && !link.sheet)
					await new Promise((ok) =>
						link.addEventListener("load", ok, { once: true }),
					);
				const looks: (string | number)[][] = [];
				for (const text of ["", "Rho", ""]) {
					t.textContent = text;
					looks.push([
						getComputedStyle(t).display,
						t.getBoundingClientRect().width,
					]);
				}
				const [empty, filled, again] = looks;
				t.remove();
				return { empty, filled, again };
			});
			assert.deepEqual(probe.empty, ["none", 0]);
			assert.notEqual(probe.filled[0], "none");
			assert.ok((probe.filled[1] as number) > 0);
			assert.deepEqual(probe.again, ["none", 0]);
		},
	);
});
