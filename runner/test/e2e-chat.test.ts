/**
 * The 對話 tab in headless Chromium (fixtures/browser.ts): typed text and
 * messages are not lost, markup from claude stays text, unread marks hold in
 * the background and over a runner restart, images reach claude. One hub
 * with web build, a NOVA runner with the fake claude, the page paired with it
 * the way the owner does, and a DeviceClient (a second paired device) to set
 * sessions up and read their history.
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
	webDirs,
} from "./fixtures/browser.ts";
import { connectDevice, startHub, type TestHub } from "./fixtures/hub.ts";
import { noisyPng, png } from "./fixtures/png.mjs";
import { namedRepos } from "./fixtures/repos.ts";
import { gitRepo, homeIn, sleep, waitFor } from "./fixtures/util.ts";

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
	const tickets = new TicketStore(join(tmp, "tickets.db"), undefined, REPOS);
	web = await webDirs();
	const built = buildWeb(web);
	const hub = await startHub({
		config,
		web,
		runners: store,
		tickets,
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
			home: homeIn(tmp),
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
async function toChatTab(page: Page) {
	await page
		.locator("nav.tabs")
		.getByRole("link", { name: "Chat", exact: true })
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

describe("chat as fox-chat (FOX-29)", () => {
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
				.getByRole("link", { name: "Runners", exact: true })
				.click();
			await toChatTab(page);
			assert.equal(await box(page).inputValue(), "打到一半的字");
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

// ---- FOX-13 ----

describe("中斷 and 撤回 in the chat (FOX-13)", () => {
	const status = (page: Page) => pane(page).locator(".busy");
	/** A turn runs: 「Claude 工作中…」, or what claude does once the list says (#9). */
	const turnShown = (page: Page) =>
		status(page)
			.getByText(/^(Claude is working…|Thinking · \d+s)$/)
			.filter({ visible: true })
			.waitFor();
	const toast = (page: Page) => chat(page).locator("fox-toast .text");
	const pending = (page: Page, text: string) =>
		items(page).locator(".msg.user.pending").filter({ hasText: text });
	const userBubble = (page: Page, text: string) =>
		items(page).locator(".msg.user:not(.pending)").filter({ hasText: text });
	/** Type into the open session's box and press 送出. */
	async function say(page: Page, text: string) {
		await box(page).fill(text);
		await pane(page).getByRole("button", { name: "Send" }).click();
		await waitFor(async () => (await box(page).inputValue()) === "", "sent");
	}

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
	/** A loaded <img>: the data: URI decoded to a picture. */
	const loaded = (l: Locator) =>
		l.evaluate(
			(i) =>
				(i as HTMLImageElement).complete &&
				(i as HTMLImageElement).naturalWidth > 0,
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
});
