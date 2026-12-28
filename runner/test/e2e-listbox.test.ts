/**
 * FOX-92 end to end: the chat box's slash menu and <fox-multi-select>'s
 * option list are one light <fox-listbox>, in headless Chromium. One hub
 * with web build, a NOVA runner with the fake claude, the page paired with
 * it, and a DeviceClient to start the session. The session's repo has many
 * `.claude/commands/` files, so the slash menu scrolls. The multi-select
 * is a stand-alone one the test puts on the page.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	type SessionHistory,
	type SigningKey,
} from "@fox/shared";
import type { Locator, Page } from "playwright";
import { RunnerStore } from "../../hub/src/runners.ts";
import type { DeviceClient } from "../src/devtools/device.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, ownerHeaders } from "./fixtures/access.ts";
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
import { msBox, msClick, msList } from "./fixtures/multi-select.ts";
import { namedRepos } from "./fixtures/repos.ts";
import { gitRepo, sleep, waitFor } from "./fixtures/util.ts";

const named = namedRepos();
const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
/** The repo's own commands: enough that the slash menu scrolls. */
const CMDS = Array.from(
	{ length: 24 },
	(_, i) => `cmd-a${String(i + 1).padStart(2, "0")}`,
);

let tmp: string;
let repo: string;
let server: TestHub["server"] | undefined;
let made: TestHub["made"] | undefined;
let runner: Runner | undefined;
let device: DeviceClient | undefined;
let admin: AdminPage | undefined;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;
let sessionId: string | undefined;

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-listbox-"));
	repo = await gitRepo(join(tmp, "repo"));
	await mkdir(join(repo, ".claude", "commands"), { recursive: true });
	for (const c of CMDS)
		await writeFile(join(repo, ".claude", "commands", `${c}.md`), "x");
	const store = new RunnerStore(join(tmp, "hub.db"));
	web = await webDirs();
	const built = buildWeb(web);
	const hub = await startHub({
		web,
		runners: store,
		repos: named.repos,
		log: () => {},
	});
	server = hub.server;
	made = hub.made;
	const paths: RunnerPaths = {
		configDir: join(tmp, "config"),
		stateDir: join(tmp, "state"),
	};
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
		slashProbeTimeoutMs: 1500,
		selfCheckIntervalMs: 60_000,
	});
	await runner.start();
	device = await connectDevice(hub.base, deviceKey, runnerKey.pub);
	await built;
	await launchBrowser().catch(() => {});
	try {
		admin = await openAdmin(hub.http, ownerHeaders);
		await pairInPage(admin.page, controlSocket(paths), "Playwright FOX-92");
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

/** The one session these tests type in (made on first use). */
async function session(): Promise<string> {
	if (sessionId) return sessionId;
	const { sessionId: id } = await dev().request<
		{ sessionId: string },
		"session.create"
	>("session.create", { cwd: repo, prompt: "FOX-92 listbox" });
	await waitFor(
		async () =>
			(
				await dev().request<SessionHistory, "session.history">(
					"session.history",
					{ sessionId: id, fromSeq: 0 },
				)
			).events.some((e) => (e.event as { type?: string }).type === "result"),
		"first result",
	);
	sessionId = id;
	return id;
}

const chat = (page: Page) => page.locator("fox-app main > fox-chat");
const pane = (page: Page) => chat(page).locator("section.pane.chat");
const box = (page: Page) => pane(page).locator(".composer textarea");
const slashOptions = (page: Page) =>
	pane(page).locator(".composer [role=option]");

/** Open the session's pane, empty the box and type `text` into it; the slash menu shows. */
async function typeSlash(page: Page, text: string) {
	const id = await session();
	await page
		.locator("nav.tabs")
		.getByRole("button", { name: "Chat", exact: true })
		.click();
	await chat(page).waitFor();
	await chat(page).locator(`button.session[data-session="${id}"]`).click();
	await pane(page).waitFor();
	const t = box(page);
	await t.fill("");
	await t.click();
	await page.keyboard.type(text);
	await slashOptions(page).first().waitFor({ state: "visible" });
}

/** The slash menu's options sit in one fox-listbox inside the composer. */
async function assertSlashListbox(page: Page) {
	const lb = pane(page).locator(".composer fox-listbox");
	assert.equal(await lb.count(), 1, "the slash menu is a fox-listbox");
	assert.equal(
		await lb.locator("[role=option]").count(),
		await slashOptions(page).count(),
		"its options are the fox-listbox's",
	);
}

/**
 * What the textarea's aria-activedescendant points at: the id, the index
 * of that option among the shown ones (-1: none), whether the textarea has
 * the focus, and whether the option lies inside the list's visible part.
 */
const slashState = (page: Page) =>
	box(page).evaluate((t) => {
		const id = t.getAttribute("aria-activedescendant") ?? "";
		const root = t.getRootNode() as Document | ShadowRoot;
		const target = id ? root.getElementById(id) : null;
		const opts = [
			...(t.closest(".composer")?.querySelectorAll("[role=option]") ?? []),
		];
		let scroller: Element | null = target;
		while (
			scroller &&
			!(
				scroller.scrollHeight > scroller.clientHeight + 1 &&
				/auto|scroll/.test(getComputedStyle(scroller).overflowY)
			)
		)
			scroller = scroller.parentElement;
		let visible = false;
		if (target && scroller) {
			const o = target.getBoundingClientRect();
			const s = scroller.getBoundingClientRect();
			visible = o.top >= s.top - 1 && o.bottom <= s.bottom + 1;
		}
		return {
			id,
			index: target ? opts.indexOf(target) : -1,
			focused: document.activeElement === t,
			scrolls: scroller !== null,
			visible,
		};
	});

/** The command an option is for (its text starts with `/name`). */
const commandOf = (text: string) =>
	CMDS.filter((c) => text.trimStart().startsWith(`/${c}`)).sort(
		(a, b) => b.length - a.length,
	)[0];

/** A stand-alone fox-multi-select with `n` options, fixed at the page's top left; its fox-multi-change values go to window.__fox92. */
async function addMultiSelect(page: Page, n: number): Promise<Locator> {
	await page.evaluate((count) => {
		document.getElementById("fox92-wrap")?.remove();
		const wrap = document.createElement("div");
		wrap.id = "fox92-wrap";
		wrap.style.position = "fixed";
		wrap.style.top = "8px";
		wrap.style.left = "8px";
		wrap.style.width = "320px";
		wrap.style.zIndex = "1000";
		const ms = document.createElement("fox-multi-select") as HTMLElement & {
			options: { value: string; label: string }[];
			label: string;
		};
		ms.options = Array.from({ length: count }, (_, i) => ({
			value: `v${i}`,
			label: `Option ${i}`,
		}));
		ms.label = "FOX-92 list";
		const w = window as unknown as { __fox92: string[][] };
		w.__fox92 = [];
		ms.addEventListener("fox-multi-change", (e) =>
			w.__fox92.push((e as CustomEvent<string[]>).detail),
		);
		wrap.append(ms);
		document.body.append(wrap);
	}, n);
	return page.locator("#fox92-wrap fox-multi-select");
}
const removeMultiSelect = (page: Page) =>
	page.evaluate(() => document.getElementById("fox92-wrap")?.remove());
const msEvents = (page: Page) =>
	page.evaluate(() => (window as unknown as { __fox92: string[][] }).__fox92);

/**
 * The box's aria-activedescendant resolved in the multi-select's shadow
 * root: the id, the option's index (-1: not found there) and whether it
 * is inside a fox-listbox in that same shadow root.
 */
const msState = (ms: Locator) =>
	ms.evaluate((host) => {
		const root = host.shadowRoot as ShadowRoot;
		const b = root.querySelector("[role=combobox]") as Element;
		const id = b.getAttribute("aria-activedescendant") ?? "";
		const target = id ? root.getElementById(id) : null;
		const opts = [...root.querySelectorAll("[role=option]")];
		return {
			id,
			index: target ? opts.indexOf(target) : -1,
			inListbox: !!target?.closest("fox-listbox"),
			focused: root.activeElement === b,
		};
	});
const msSelectedValues = (ms: Locator) =>
	ms.evaluate((host) =>
		[
			...(host.shadowRoot as ShadowRoot).querySelectorAll(
				'[role=option][aria-selected="true"]',
			),
		].map((o) => o.textContent?.replace("✓", "").trim()),
	);

describe("the slash menu as <fox-listbox> (FOX-92)", () => {
	btest(
		"/ opens the menu; ↓ / ↑ move the active option round the list, it scrolls into view, the textarea keeps the focus and its aria-activedescendant names the active option [FOX-92 AC1]",
		async (page) => {
			await typeSlash(page, "/");
			await assertSlashListbox(page);
			const n = await slashOptions(page).count();
			assert.ok(n >= CMDS.length, `${n} options`);
			const first = await slashState(page);
			assert.ok(first.id, "aria-activedescendant set while the menu is open");
			assert.equal(first.index, 0, "the first option is active");
			assert.ok(first.focused, "the textarea has the focus");
			assert.ok(first.scrolls, "the list scrolls (more than it shows)");
			// ↑ on the first wraps to the last, scrolled into view.
			await page.keyboard.press("ArrowUp");
			let s = await slashState(page);
			assert.equal(s.index, n - 1, "↑ from the first: the last");
			assert.ok(s.visible, "the last option scrolled into view");
			assert.ok(s.focused);
			// ↓ on the last wraps to the first.
			await page.keyboard.press("ArrowDown");
			s = await slashState(page);
			assert.equal(s.index, 0, "↓ from the last: the first");
			assert.ok(s.visible, "the first option scrolled into view");
			// Down the list: each step one further, always in view.
			const ids = new Set([s.id]);
			for (let i = 1; i < n; i++) {
				await page.keyboard.press("ArrowDown");
				s = await slashState(page);
				assert.equal(s.index, i, `↓ #${i}`);
				assert.ok(s.visible, `option ${i} in view`);
				assert.ok(s.focused, "focus stays in the textarea");
				ids.add(s.id);
			}
			assert.equal(ids.size, n, "each option has its own id");
			await page.keyboard.press("ArrowUp");
			assert.equal((await slashState(page)).index, n - 2, "↑ goes back one");
			await page.keyboard.press("Escape");
			assert.equal(await slashOptions(page).count(), 0, "Esc closes");
			assert.equal(
				await box(page).getAttribute("aria-activedescendant"),
				null,
				"no aria-activedescendant once closed",
			);
		},
	);

	btest(
		"Enter on the active option, or a click on an option, puts `/name ` in the box and closes the menu, as before [FOX-92 AC2]",
		async (page) => {
			await typeSlash(page, "/cmd-");
			await assertSlashListbox(page);
			await page.keyboard.press("ArrowDown");
			await page.keyboard.press("ArrowDown");
			const s = await slashState(page);
			assert.equal(s.index, 2, "two ↓: the third option is active");
			const activeText =
				(await slashOptions(page).nth(s.index).textContent()) ?? "";
			const name = commandOf(activeText);
			assert.ok(name, `an own command: ${activeText}`);
			await page.keyboard.press("Enter");
			assert.equal(await box(page).inputValue(), `/${name} `);
			assert.equal(await slashOptions(page).count(), 0, "menu closed");

			await typeSlash(page, "/cmd-");
			const clicked = commandOf(
				(await slashOptions(page).nth(4).textContent()) ?? "",
			);
			assert.ok(clicked);
			await slashOptions(page).nth(4).click();
			assert.equal(await box(page).inputValue(), `/${clicked} `);
			assert.equal(await slashOptions(page).count(), 0, "menu closed");
			assert.ok(
				await box(page).evaluate((t) => document.activeElement === t),
				"the click leaves the focus in the textarea",
			);
			await box(page).fill("");
		},
	);
});

describe("<fox-multi-select>'s list as <fox-listbox> (FOX-92)", () => {
	btest(
		"open: ↓ / ↑ move the active option, Enter / Space / a click toggle one, the box's aria-activedescendant resolves in the shadow root, fox-multi-change still fires [FOX-92 AC3]",
		async (page) => {
			const ms = await addMultiSelect(page, 5);
			try {
				await msClick(ms);
				await msList(ms).waitFor();
				assert.equal(
					await ms.evaluate(
						(h) =>
							h.shadowRoot?.querySelectorAll("fox-listbox [role=option]")
								.length ?? 0,
					),
					5,
					"the options are a fox-listbox's in the shadow root",
				);
				let s = await msState(ms);
				assert.equal(s.index, 0, `the first option is active (${s.id})`);
				assert.ok(s.inListbox, "the active option is in the fox-listbox");
				assert.ok(s.focused, "the box has the focus");
				const b = msBox(ms);
				await b.press("ArrowDown");
				await b.press("ArrowDown");
				s = await msState(ms);
				assert.equal(s.index, 2, "two ↓: the third");
				await b.press("ArrowUp");
				assert.equal((await msState(ms)).index, 1, "↑: back one");
				await b.press("ArrowUp");
				await b.press("ArrowUp");
				assert.equal(
					(await msState(ms)).index,
					4,
					"↑ from the first: the last",
				);
				await b.press("ArrowDown");
				assert.equal(
					(await msState(ms)).index,
					0,
					"↓ from the last: the first",
				);

				await b.press("ArrowDown");
				await b.press("Enter");
				assert.deepEqual(await msSelectedValues(ms), ["Option 1"]);
				await b.press("ArrowDown");
				await b.press(" ");
				assert.deepEqual(await msSelectedValues(ms), ["Option 1", "Option 2"]);
				s = await msState(ms);
				assert.equal(s.index, 2, "toggling keeps the active option");
				assert.ok(await msList(ms).isVisible(), "the list stays open");
				await ms.locator("[role=option]").nth(4).click();
				assert.deepEqual(await msSelectedValues(ms), [
					"Option 1",
					"Option 2",
					"Option 4",
				]);
				assert.deepEqual(await msEvents(page), [
					["v1"],
					["v1", "v2"],
					["v1", "v2", "v4"],
				]);
				assert.ok((await msState(ms)).focused, "focus stays on the box");
			} finally {
				await removeMultiSelect(page);
			}
		},
	);
});

describe("one look for both lists, from listbox.css (FOX-92)", () => {
	/** Padding, background, and whether listbox.css is loaded in its tree scope, of one option. */
	const look = (o: Locator) =>
		o.evaluate((e) => {
			const cs = getComputedStyle(e);
			const root = e.getRootNode() as Document | ShadowRoot;
			const link = [
				...root.querySelectorAll<HTMLLinkElement>("link[rel=stylesheet]"),
			].find((l) =>
				new URL(l.href, location.href).pathname.endsWith("/listbox.css"),
			);
			return {
				padding: `${cs.paddingTop} ${cs.paddingRight} ${cs.paddingBottom} ${cs.paddingLeft}`,
				bg: cs.backgroundColor,
				css: !!link?.sheet,
			};
		});

	btest(
		"the slash menu's and the multi-select's option rows have the same padding, active and hover background, both from a loaded listbox.css [FOX-92 AC4]",
		async (page) => {
			// The slash menu.
			await typeSlash(page, "/cmd-");
			const sIdle = await look(slashOptions(page).nth(3));
			const sActive = await look(slashOptions(page).nth(0));
			await slashOptions(page).nth(3).hover();
			const sHover = await look(slashOptions(page).nth(3));
			await page.mouse.move(0, 0);
			await page.keyboard.press("Escape");
			await box(page).fill("");

			// The multi-select.
			const ms = await addMultiSelect(page, 5);
			try {
				await msClick(ms);
				await msList(ms).waitFor();
				await page.mouse.move(0, 0);
				const opts = ms.locator("[role=option]");
				const mIdle = await look(opts.nth(3));
				const mActive = await look(opts.nth(0));
				await opts.nth(3).hover();
				const mHover = await look(opts.nth(3));
				await page.mouse.move(0, 0);

				assert.ok(sActive.css, "listbox.css loaded in the page");
				assert.ok(mActive.css, "listbox.css loaded in the shadow root");
				assert.equal(mIdle.padding, sIdle.padding, "same row padding");
				assert.equal(mActive.bg, sActive.bg, "same active background");
				assert.equal(mHover.bg, sHover.bg, "same hover background");
				assert.notEqual(sActive.bg, sIdle.bg, "the active row stands out");
				assert.notEqual(sHover.bg, sIdle.bg, "a hovered row stands out");
			} finally {
				await removeMultiSelect(page);
			}
		},
	);
});
