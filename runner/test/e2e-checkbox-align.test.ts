/**
 * FOX-166 end to end: checkboxes and radios keep their native size and sit
 * on one line with their own text, vertically centred, wherever they show:
 * the runner card's Repos (the ability matrix's have no text: size only), a ticket's manual steps, question
 * cards (multi- and single-select) and markdown task lists. Measured in
 * headless Chromium on one hub (two repos listed, one ticket with a manual
 * step) with one approved runner the page is paired with; a DeviceClient
 * sets the chat sessions up. Each test reloads the page.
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
import { TicketStore } from "../../hub/src/tickets.ts";
import type { DeviceClient } from "../src/devtools/device.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, ownerHeaders } from "./fixtures/access.ts";
import {
	buildWeb,
	closeBrowser,
	launchBrowser,
	openAdmin,
	pairInPage,
	runnerDetails,
	webDirs,
} from "./fixtures/browser.ts";
import { connectDevice, startHub, type TestHub } from "./fixtures/hub.ts";
import { manualItem } from "./fixtures/manual-steps.ts";
import { namedRepos } from "./fixtures/repos.ts";
import { openTicket } from "./fixtures/tickets-ui.ts";
import { gitRepo, sleep, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const DESKTOP = { width: 1400, height: 900 };
const PHONE = { width: 390, height: 800 };

const named = namedRepos();
const REPO_NAMES = named.repos.map((r) => r.name);

let tmp: string;
let cwd: string;
let hub: TestHub | undefined;
let tickets: TicketStore | undefined;
let ticketId = 0;
let runner: Runner | undefined;
let device: DeviceClient | undefined;
let admin: Awaited<ReturnType<typeof openAdmin>> | undefined;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;
let paths: RunnerPaths;

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-checkbox-"));
	cwd = gitRepo(join(tmp, "repo"));
	const runners = new RunnerStore(join(tmp, "hub.db"));
	tickets = new TicketStore(join(tmp, "hub.db"), undefined, named.repos);
	const t = tickets.create(
		{
			title: "checkbox look",
			repo: "fox",
			story: "s",
			acceptance: ["a"],
			weight: "light",
		},
		"user",
	);
	ticketId = t.id;
	tickets.addManualStep(
		t.id,
		{ title: "Restart the service", note: "by hand", when: "after" },
		"user",
	);
	web = await webDirs();
	const built = buildWeb(web);
	hub = await startHub({
		web,
		runners,
		tickets,
		repos: named.repos,
		log: () => {},
	});

	paths = { configDir: join(tmp, "config"), stateDir: join(tmp, "state") };
	const claudeConfigDir = join(tmp, "claude");
	for (const dir of [paths.configDir, paths.stateDir, claudeConfigDir])
		await mkdir(dir, { recursive: true, mode: 0o700 });
	await writeFile(
		join(paths.stateDir, "settings.json"),
		JSON.stringify({ autoStart: false }),
		{ mode: 0o600 },
	);
	await writeFile(
		join(claudeConfigDir, ".credentials.json"),
		JSON.stringify({
			claudeAiOauth: {
				accessToken: "x",
				refreshToken: "x",
				expiresAt: Date.now() + 24 * 3_600_000,
			},
		}),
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
	const { pub } = await loadOrCreateRunnerKey(paths.configDir);
	runners.add(pub, "NOVA", "nova");
	runner = new Runner({
		paths,
		home: join(tmp, "home"),
		claudeConfigDir,
		hubUrl: `${hub.base}/runner/ws`,
		hubHeaders: async () => ({
			"Cf-Access-Jwt-Assertion": await jwt(
				{ common_name: "runner.access" },
				"aud-runner",
			),
		}),
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: () => {},
		selfCheckIntervalMs: 60_000,
		quotaProbeIdleMs: 3_600_000,
	});
	await runner.start();
	device = await connectDevice(hub.base, deviceKey, pub);
	await built;
	// Without Chromium each test fails on its own (launchBrowser says why).
	if (!(await launchBrowser().catch(() => undefined))) return;
	admin = await openAdmin(hub.http, ownerHeaders);
	admin.page.setDefaultTimeout(10_000);
	await pairInPage(admin.page, controlSocket(paths));
	await admin.page.locator("nav.tabs").waitFor({ state: "visible" });
});

after(() => named.remove());
after(async () => {
	await admin?.context.close();
	await closeBrowser();
	device?.close();
	await runner?.stop();
	hub?.made.close();
	hub?.server.close();
	if (tmp) await rm(tmp, { recursive: true, force: true });
	if (web) await rm(web.distDir, { recursive: true, force: true });
});

/** A browser test at a viewport size, on a freshly loaded page at `hash`. */
const btest = (
	name: string,
	size: { width: number; height: number },
	hash: string,
	fn: (page: Page) => Promise<void>,
) =>
	test(name, async () => {
		await launchBrowser();
		assert.ok(admin, "the page paired in before()");
		const { page, errors } = admin;
		await admin.refreshHeaders();
		await page.setViewportSize(size);
		await page.evaluate((h) => {
			location.hash = h;
		}, hash);
		await page.reload();
		await page.locator("nav.tabs").waitFor({ state: "visible" });
		errors.length = 0;
		await fn(page);
		await sleep(100);
		assert.deepEqual(errors, []);
	});

// ---- sessions ----

const dev = () => device as DeviceClient;
const historyOf = async (sessionId: string) =>
	(
		await dev().request<SessionHistory, "session.history">("session.history", {
			sessionId,
			fromSeq: 0,
		})
	).events.map((e) => e.event as Record<string, unknown>);
/** A session whose first message is `prompt`, once its history has an event of `type`. */
async function session(prompt: string, type: string) {
	const { sessionId } = await dev().request<
		{ sessionId: string },
		"session.create"
	>("session.create", { cwd, prompt });
	await waitFor(
		async () => (await historyOf(sessionId)).some((e) => e.type === type),
		`${type} in ${sessionId}`,
	);
	return sessionId;
}
const emit = (o: object) =>
	`EMIT ${Buffer.from(JSON.stringify(o)).toString("base64")}`;
/** A multi-select AskUserQuestion that claude waits on (no tool_result follows). */
const MULTI_ASK = emit({
	type: "control_request",
	request_id: "req-multi",
	request: {
		subtype: "can_use_tool",
		tool_name: "AskUserQuestion",
		display_name: "AskUserQuestion",
		input: {
			questions: [
				{
					question: "Which fruits?",
					header: "Fruits",
					multiSelect: true,
					options: [
						{ label: "Apple", description: "red" },
						{ label: "Pear", description: "green" },
					],
				},
			],
		},
		tool_use_id: "toolu_multi",
		requires_user_interaction: true,
	},
});

const chat = (page: Page) => page.locator("fox-app main > fox-chat");
const items = (page: Page) => chat(page).locator("section.pane.chat .items");
async function openSession(page: Page, id: string) {
	await page
		.locator("nav.tabs")
		.getByRole("button", { name: "Chat", exact: true })
		.click();
	await chat(page).locator(`button.session[data-session="${id}"]`).click();
	await chat(page)
		.locator(`button.session.active[data-session="${id}"]`)
		.waitFor();
	await items(page).waitFor();
}

// ---- measuring ----

const r1 = (n: number) => Math.round(n * 10) / 10;
type Rect = Record<
	"left" | "right" | "top" | "bottom" | "width" | "height",
	number
>;
/** A checkbox or radio and its own text: the first text after it in its label (or its parent), line by line. */
interface Mark {
	name: string;
	box: Rect;
	/** The text's first line. */
	text: Rect;
	/** How many lines the text takes. */
	lines: number;
}
async function markOf(input: Locator, name: string): Promise<Mark> {
	await input.waitFor({ state: "attached" });
	const m = await input.evaluate((e) => {
		const scope = e.closest("label") ?? e.parentElement;
		if (!scope) throw new Error("the input has no parent");
		const walk = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
		while (walk.nextNode()) {
			const n = walk.currentNode;
			if (!n.textContent?.trim()) continue;
			if (!(e.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING))
				continue;
			const range = document.createRange();
			range.selectNodeContents(n);
			const rs = [...range.getClientRects()].filter((r) => r.width > 0);
			if (!rs.length) continue;
			const tops = new Set(rs.map((r) => Math.round(r.top)));
			// No helper function here: tsx would wrap it in __name, unknown in the page.
			const b = e.getBoundingClientRect();
			const t = rs[0];
			return {
				box: {
					left: b.left,
					right: b.right,
					top: b.top,
					bottom: b.bottom,
					width: b.width,
					height: b.height,
				},
				text: {
					left: t.left,
					right: t.right,
					top: t.top,
					bottom: t.bottom,
					width: t.width,
					height: t.height,
				},
				lines: tops.size,
			};
		}
		throw new Error("no text after the input");
	});
	return { name, ...m };
}
const mid = (r: Rect) => (r.top + r.bottom) / 2;
const show = (m: Mark) =>
	`${m.name}: box ${r1(m.box.width)}x${r1(m.box.height)} at (${r1(m.box.left)}, ${r1(m.box.top)}), text at (${r1(m.text.left)}, ${r1(m.text.top)}) on ${m.lines} line(s)`;
/** What is wrong with a mark's look; [] when nothing is. */
function badLook(m: Mark): string[] {
	const bad: string[] = [];
	if (m.box.width > 20 || m.box.height > 20)
		bad.push(
			`${m.name}: box is ${r1(m.box.width)}x${r1(m.box.height)}px (want ≤ 20x20)`,
		);
	const off = Math.abs(mid(m.box) - mid(m.text));
	if (off > 2)
		bad.push(
			`${m.name}: box and text centres ${r1(off)}px apart (want ≤ 2: on one line)`,
		);
	if (m.box.right > m.text.left + 0.5)
		bad.push(
			`${m.name}: box right ${r1(m.box.right)} past its text's left ${r1(m.text.left)}`,
		);
	return bad;
}
function assertLook(marks: Mark[], more: string[] = []) {
	const bad = [...marks.flatMap(badLook), ...more];
	assert.ok(!bad.length, `${bad.join("\n")}\n${marks.map(show).join("\n")}`);
}

/**
 * The repos' checkboxes in NOVA's Details dialog (FOX-165), once every listed
 * one is there.
 */
async function repoMarks(page: Page): Promise<Mark[]> {
	const dialog = await runnerDetails(
		page.locator('fox-runners article.runner-card[data-runner="nova"]'),
	);
	const repos: Mark[] = [];
	for (const r of REPO_NAMES) {
		const box = dialog.locator(`input[name="repo-${r}"]`);
		await box.waitFor();
		repos.push(await markOf(box, r));
	}
	return repos;
}
/** The ability matrix's checkboxes (FOX-224) over 20px, by name. */
async function bigMatrixBoxes(page: Page): Promise<string[]> {
	const boxes = page.locator("fox-ability-matrix input[type=checkbox]");
	await boxes.first().waitFor();
	return boxes.evaluateAll((all) =>
		all
			.filter((e) => e.clientWidth > 20 || e.clientHeight > 20)
			.map((e) => `${e.ariaLabel}: ${e.clientWidth}x${e.clientHeight}px`),
	);
}
/** Each repo on a line of its own, below the one before. */
function repoRows(repos: Mark[]): string[] {
	const bad: string[] = [];
	for (const [i, m] of repos.entries()) {
		if (m.lines !== 1) bad.push(`${m.name}: name on ${m.lines} lines`);
		const prev = repos[i - 1];
		if (prev && m.box.top < prev.box.bottom - 0.5)
			bad.push(`${m.name} shares a line with ${prev.name}`);
	}
	return bad;
}

async function noSideScroll(page: Page): Promise<string[]> {
	const m = await page.evaluate(() => ({
		sw: document.documentElement.scrollWidth,
		cw: document.documentElement.clientWidth,
	}));
	return m.sw <= m.cw ? [] : [`page scrolls sideways: ${m.sw} > ${m.cw}`];
}

// ---- tests ----

describe("checkboxes and radios at native size beside their text (FOX-166)", () => {
	btest(
		"1400px, Runners: the ability matrix's checkboxes are at most 20px, and so is each Repos checkbox, on its text's line and centred with it; each repo on its own line, checkbox left of its name [FOX-166 AC1] [FOX-180 AC1]",
		DESKTOP,
		"#/runners",
		async (page) => {
			const big = await bigMatrixBoxes(page);
			const repos = await repoMarks(page);
			assertLook(repos, [...big, ...repoRows(repos)]);
		},
	);

	btest(
		"1400px, a ticket's manual step: its checkbox is at most 20px, on its title's line and centred with it [FOX-166 AC2]",
		DESKTOP,
		"#/tickets",
		async (page) => {
			await openTicket(page, ticketId);
			const step = manualItem(page, "M1");
			await step.waitFor();
			assertLook([
				await markOf(step.locator('input[type="checkbox"]'), "manual step M1"),
			]);
		},
	);

	btest(
		"1400px, a multi-select and a single-select question card and a markdown task list: each checkbox and radio is at most 20px, on its text's line and centred with it [FOX-166 AC3]",
		DESKTOP,
		"#/chat",
		async (page) => {
			const marks: Mark[] = [];
			const multi = await session(MULTI_ASK, "result");
			await openSession(page, multi);
			const mCard = items(page).locator("fox-ask-card");
			await mCard.getByText("Fruits: Which fruits?").waitFor();
			for (const v of ["Apple", "Pear"])
				marks.push(
					await markOf(
						mCard.locator(`input[type="checkbox"][value="${v}"]`),
						`multi-select ${v}`,
					),
				);
			const single = await session("ASK", "control_request");
			await openSession(page, single);
			const sCard = items(page).locator("fox-ask-card");
			await sCard.getByText("Color: Which color?").waitFor();
			for (const v of ["Red", "Blue"])
				marks.push(
					await markOf(
						sCard.locator(`input[type="radio"][value="${v}"]`),
						`single-select ${v}`,
					),
				);
			const md = await session("\n\n- [ ] a\n- [x] b", "result");
			await openSession(page, md);
			const tasks = items(page).locator(".msg.assistant li.task");
			await waitFor(async () => (await tasks.count()) === 2, "two task items");
			for (const [i, t] of ["a", "b"].entries())
				marks.push(
					await markOf(
						tasks.nth(i).locator('input[type="checkbox"]'),
						`task ${t}`,
					),
				);
			assertLook(marks);
		},
	);

	btest(
		"390px, Runners: the page does not scroll sideways; each Repos checkbox stays on its text's line [FOX-166 AC4] [FOX-180 AC1]",
		PHONE,
		"#/runners",
		async (page) => {
			const repos = await repoMarks(page);
			const bad = await noSideScroll(page);
			for (const m of repos) {
				const off = Math.abs(mid(m.box) - mid(m.text));
				if (off > 2 || m.box.right > m.text.left + 0.5)
					bad.push(
						`${m.name}: checkbox not beside its text (centres ${r1(off)}px apart, box right ${r1(m.box.right)}, text left ${r1(m.text.left)})`,
					);
			}
			assert.ok(
				!bad.length,
				`${bad.join("\n")}\n${repos.map(show).join("\n")}`,
			);
		},
	);
});
