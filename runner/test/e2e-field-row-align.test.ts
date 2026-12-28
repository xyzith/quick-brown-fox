/**
 * FOX-141 end to end: the settings rows (`.wt-row` with a <fox-field>) of the
 * Runners, Daily tests and Chat tabs line up, the runner card's three number
 * boxes are alike and narrow, and the ability matrix's checkboxes keep their
 * size, centred in their cells. Measured in headless Chromium on one hub with one
 * approved runner the page is paired with; a second runner connects, not
 * approved, for the Approve row. Each test reloads the page.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Repo } from "@fox/shared";
import type { Locator, Page } from "playwright";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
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
import { startHub, type TestHub } from "./fixtures/hub.ts";
import { button } from "./fixtures/tickets-ui.ts";
import { gitRepo, sleep, waitFor, withSync } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const DESKTOP = { width: 1400, height: 900 };
const PHONE = { width: 390, height: 800 };

let tmp: string;
let repos: Repo[];
let hub: TestHub | undefined;
let admin: Awaited<ReturnType<typeof openAdmin>> | undefined;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;
const live: Runner[] = [];

const pathsOf = (id: string): RunnerPaths => ({
	configDir: join(tmp, `${id}-config`),
	stateDir: join(tmp, id),
});

/** Starts runner `id` (auto-start off, logged in) on the hub; `approve` first puts its key in the store. */
async function bring(id: string, approve?: (pub: string) => void) {
	const paths = pathsOf(id);
	const claudeConfigDir = join(tmp, `${id}-claude`);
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
	const { pub } = await loadOrCreateRunnerKey(paths.configDir);
	approve?.(pub);
	const runner = new Runner({
		paths,
		home: join(tmp, `${id}-home`),
		claudeConfigDir,
		hubUrl: `${hub?.base}/runner/ws`,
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
	live.push(runner);
	await runner.start();
	return pub;
}

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-field-row-"));
	repos = [{ name: "fox", path: withSync(gitRepo(join(tmp, "repo"))) }];
	const runners = new RunnerStore(join(tmp, "hub.db"));
	web = await webDirs();
	const built = buildWeb(web);
	// fox-daily loads /admin/api/tickets with its records (FOX-171): the hub
	// mounts that only with a TicketStore.
	const tickets = new TicketStore(join(tmp, "hub.db"), undefined, repos);
	hub = await startHub({ web, runners, tickets, repos, log: () => {} });
	await bring("nova", (pub) => runners.add(pub, "NOVA", "nova"));
	await waitFor(() => hub?.relay.runnerState("nova").online, "NOVA online");
	await built;
	// Without Chromium each test fails on its own (launchBrowser says why).
	if (!(await launchBrowser().catch(() => undefined))) return;
	admin = await openAdmin(hub.http, ownerHeaders);
	admin.page.setDefaultTimeout(10_000);
	await pairInPage(admin.page, controlSocket(pathsOf("nova")));
	await admin.page.locator("nav.tabs").waitFor({ state: "visible" });
});

after(async () => {
	await admin?.context.close();
	await closeBrowser();
	for (const r of live) await r.stop();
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

// ---- page helpers ----

/** NOVA's card, once the hub's and the runner's settings are in its boxes. */
async function novaCard(page: Page): Promise<Locator> {
	const card = page.locator(
		'fox-runners article.runner-card[data-runner="nova"]',
	);
	await card.waitFor();
	await waitFor(
		() =>
			card.locator('input[type="number"]').evaluateAll((all) => {
				// The agents' own boxes (FOX-197) are not the runner's.
				const own = all.filter((e) => !e.closest("fox-agent-details"));
				return (
					own.length === 3 &&
					own.every((e) => {
						const i = e as HTMLInputElement;
						return i.value !== "" && !i.disabled;
					})
				);
			}),
		"the card's three number boxes filled and enabled",
		10_000,
	);
	return card;
}

/** The card's number settings: the label of each box and its button. */
const NUMBER_ROWS = [
	["Max concurrent tickets", "Save"],
	["Max concurrent test jobs", "Save test jobs"],
	["Delete archived sessions after", "Save days"],
] as const;

/** The daily settings row's controls, once the runners are in the select. */
async function dailyRow(page: Page) {
	// Its own form; the Weekly check section has another (FOX-261).
	const form = page.locator("fox-daily > fox-form");
	const runner = form.locator('select[name="runner"]');
	await runner.locator("option", { hasText: "NOVA" }).waitFor({
		state: "attached",
	});
	return {
		runner,
		time: form.locator('input[name="time"]'),
		save: button(form, "Save"),
		labels: form.locator("fox-field > label"),
	};
}

// ---- measuring ----

const r1 = (n: number) => Math.round(n * 10) / 10;
type Box = Record<
	"left" | "right" | "top" | "bottom" | "width" | "height",
	number
>;
async function boxOf(l: Locator): Promise<Box> {
	await l.waitFor();
	return l.evaluate((e) => {
		const { left, right, top, bottom, width, height } =
			e.getBoundingClientRect();
		return { left, right, top, bottom, width, height };
	});
}

/** Largest minus smallest. */
const spread = (ns: number[]) => Math.max(...ns) - Math.min(...ns);

/** What is wrong with a row whose `controls` should share top, bottom and height; "" when nothing is. */
async function misaligned(
	row: string,
	controls: Record<string, Locator>,
): Promise<string> {
	const boxes: [string, Box][] = [];
	for (const [name, l] of Object.entries(controls))
		boxes.push([name, await boxOf(l)]);
	const [top, bottom, height] = (["top", "bottom", "height"] as const).map(
		(k) => spread(boxes.map(([, b]) => b[k])),
	);
	if (top <= 1 && bottom <= 1 && height <= 1) return "";
	return `${row}: top differs by ${r1(top)}px, bottom by ${r1(bottom)}px, height by ${r1(height)}px (want ≤ 1); ${boxes
		.map(
			([n, b]) =>
				`${n} top ${r1(b.top)} bottom ${r1(b.bottom)} height ${r1(b.height)}`,
		)
		.join("; ")}`;
}
async function assertAligned(row: string, controls: Record<string, Locator>) {
	const bad = await misaligned(row, controls);
	assert.ok(!bad, bad);
}

/** The ability matrix's checkboxes (FOX-224), each with the cell it is in. */
async function matrixMarks(page: Page) {
	const boxes = page.locator("fox-ability-matrix input[type=checkbox]");
	await boxes.first().waitFor();
	return boxes.evaluateAll((all) =>
		all.map((e) => {
			const cell = e.closest("td");
			if (!cell) throw new Error("a checkbox outside a cell");
			const b = e.getBoundingClientRect();
			const c = cell.getBoundingClientRect();
			return {
				name: e.ariaLabel ?? "",
				width: b.width,
				height: b.height,
				offX: (b.left + b.right - c.left - c.right) / 2,
				offY: (b.top + b.bottom - c.top - c.bottom) / 2,
			};
		}),
	);
}
/** The checkboxes are equally big and centred in their cells. */
async function assertMatrix(page: Page) {
	const marks = await matrixMarks(page);
	assert.ok(marks.length >= 4, `${marks.length} checkboxes`);
	const all = JSON.stringify(marks);
	for (const k of ["width", "height"] as const)
		assert.ok(spread(marks.map((m) => m[k])) <= 1, `${k}s differ: ${all}`);
	for (const m of marks)
		assert.ok(
			Math.abs(m.offX) <= 2 && Math.abs(m.offY) <= 2,
			`${m.name} is off its cell's centre: ${all}`,
		);
}

async function noSideScroll(page: Page, what: string) {
	const m = await page.evaluate(() => ({
		sw: document.documentElement.scrollWidth,
		// The tab's own scroller, which would hide an overflow from the page.
		inner: [...document.querySelectorAll("fox-app main, fox-app main > *")]
			.filter((e) => e.scrollWidth > e.clientWidth && e.clientWidth > 0)
			.map((e) => `${e.localName} ${e.scrollWidth} > ${e.clientWidth}`),
		w: innerWidth,
	}));
	assert.ok(m.sw <= m.w, `${what} scrolls sideways: ${m.sw} > ${m.w}`);
	assert.deepEqual(m.inner, [], `${what}: wider than its pane`);
}

// ---- tests ----

describe("settings rows line up (FOX-141)", () => {
	btest(
		"1400px, a runner card: each of the three number rows has its box and button at one height, tops and bottoms level [FOX-141 AC1]",
		DESKTOP,
		"#/runners",
		async (page) => {
			const card = await runnerDetails(await novaCard(page));
			const bad: string[] = [];
			for (const [label, save] of NUMBER_ROWS)
				bad.push(
					await misaligned(label, {
						box: card.getByLabel(label),
						[save]: button(card, save),
					}),
				);
			assert.ok(!bad.some(Boolean), bad.filter(Boolean).join("\n"));
		},
	);

	btest(
		"1400px, Daily tests: the Runner select, the Time box and Save are level and equally high, the two labels start level [FOX-141 AC2] [FOX-180 AC2]",
		DESKTOP,
		"#/daily",
		async (page) => {
			const { runner, time, save, labels } = await dailyRow(page);
			const controls = await misaligned("Daily tests row", {
				Runner: runner,
				Time: time,
				Save: save,
			});
			assert.equal(await labels.count(), 2, "Runner and Time labels");
			const tops = [
				(await boxOf(labels.nth(0))).top,
				(await boxOf(labels.nth(1))).top,
			];
			const label =
				spread(tops) <= 1
					? ""
					: `label tops differ by ${r1(spread(tops))}px: Runner ${r1(tops[0])}, Time ${r1(tops[1])}`;
			assert.ok(
				!controls && !label,
				[controls, label].filter(Boolean).join("\n"),
			);
		},
	);

	btest(
		"1400px, renaming a runner: the Name box, Save and Cancel are level and equally high [FOX-141 AC3]",
		DESKTOP,
		"#/runners",
		async (page) => {
			const card = await runnerDetails(await novaCard(page));
			await button(card, "Rename").click();
			const name = card.locator('input[name="name"]');
			const row = card
				.locator(".wt-row")
				.filter({ has: page.locator('input[name="name"]') });
			await assertAligned("rename row", {
				Name: name,
				Save: button(row, "Save"),
				Cancel: button(row, "Cancel"),
			});
		},
	);

	btest(
		"1400px, a login waiting for its code: the Code box and Submit code are level and equally high [FOX-141 AC3]",
		DESKTOP,
		"#/runners",
		async (page) => {
			const card = await novaCard(page);
			await card.locator("button.login").click();
			const flow = card.locator("div.login-flow");
			await flow.waitFor();
			try {
				await assertAligned("login code row", {
					Code: flow.locator('input[name="code"]'),
					"Submit code": button(flow, "Submit code"),
				});
			} finally {
				await button(flow, "Cancel").click();
				await flow.waitFor({ state: "detached" });
			}
		},
	);

	btest(
		"1400px, New chat in its own worktree: the Mode select and the base branch box are level and equally high [FOX-141 AC3]",
		DESKTOP,
		"#/chat",
		async (page) => {
			const form = page.locator("fox-chat section.pane.new");
			const mode = form.locator('select[name="mode"]');
			await mode.selectOption("worktree");
			await assertAligned("Mode row", {
				Mode: mode,
				"base branch": form.locator('input[name="base"]'),
			});
		},
	);

	btest(
		"1400px, a runner waiting for approval: the Name box and Approve are level and equally high [FOX-141 AC3]",
		DESKTOP,
		"#/runners",
		async (page) => {
			const pub = await bring("lab");
			const row = page.locator(`li.runner.pending[data-pub="${pub}"]`);
			await assertAligned("approve row", {
				Name: row.locator('input[name="name"]'),
				Approve: button(row, "Approve"),
			});
		},
	);

	btest(
		"1400px, a runner card: the three number boxes are equally narrow (at most 120px), start level and fit their largest value; the three buttons end at the card's content edge [FOX-141 AC4]",
		DESKTOP,
		"#/runners",
		async (page) => {
			const card = await runnerDetails(await novaCard(page));
			const edge = await card.evaluate((e) => {
				const s = getComputedStyle(e);
				return (
					e.getBoundingClientRect().right -
					Number.parseFloat(s.borderRightWidth) -
					Number.parseFloat(s.paddingRight)
				);
			});
			const boxes: Box[] = [];
			const rights: number[] = [];
			const bad: string[] = [];
			for (const [label, save] of NUMBER_ROWS) {
				const input = card.getByLabel(label);
				boxes.push(await boxOf(input));
				rights.push((await boxOf(button(card, save))).right);
				// The inner editor leaves the spinner its room, and scrollWidth
				// grows past clientWidth once the text does not fit in it.
				const fit = await input.evaluate((e) => {
					const i = e as HTMLInputElement;
					const was = i.value;
					i.value = i.max;
					const m = { max: i.max, sw: i.scrollWidth, cw: i.clientWidth };
					i.value = was;
					return m;
				});
				assert.match(fit.max, /^\d+$/, `${label} has a max`);
				if (fit.sw > fit.cw)
					bad.push(
						`${label}: ${fit.max} is clipped, needs ${fit.sw}px of ${fit.cw}px`,
					);
			}
			const list = (ns: number[]) => ns.map(r1).join(" / ");
			const widths = boxes.map((b) => b.width);
			const lefts = boxes.map((b) => b.left);
			if (spread(widths) > 1 || Math.max(...widths) > 120)
				bad.push(`box widths ${list(widths)} (want equal and ≤ 120)`);
			if (spread(lefts) > 1)
				bad.push(`box left edges ${list(lefts)} (want equal)`);
			if (rights.some((r) => Math.abs(r - edge) > 1))
				bad.push(
					`button right edges ${list(rights)} (want the card's content edge ${r1(edge)})`,
				);
			assert.ok(!bad.length, bad.join("\n"));
		},
	);

	btest(
		"1400px, Runners: the ability matrix's checkboxes are equally big and centred in their cells [FOX-141 AC5]",
		DESKTOP,
		"#/runners",
		assertMatrix,
	);

	btest(
		"390px, Runners: nothing scrolls sideways, the ability matrix's checkboxes are equally big and centred in their cells [FOX-141 AC6] [FOX-180 AC2]",
		PHONE,
		"#/runners",
		async (page) => {
			await novaCard(page);
			await noSideScroll(page, "Runners");
			await assertMatrix(page);
		},
	);

	btest(
		"390px, Daily tests: nothing scrolls sideways [FOX-141 AC6] [FOX-180 AC2]",
		PHONE,
		"#/daily",
		async (page) => {
			await dailyRow(page);
			// Hidden until its settings load.
			await page.locator("fox-weekly fox-form").waitFor();
			await noSideScroll(page, "Daily tests");
		},
	);
});
