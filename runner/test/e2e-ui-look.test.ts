/**
 * FOX-110 in the browser: the ghost / outline buttons (primary the only
 * solid one, danger a red outline, a keyboard focus ring) and the ticket
 * detail as a stack of section cards with the actions card before Story.
 * One hub with a NOVA runner (fake claude, auto-start off) and one page
 * paired with it (fixtures/tickets-ui.ts `pairedPage`). Looks are read as
 * computed styles in Chromium; colours are turned into sRGB bytes by
 * drawing them on a 1x1 canvas in the page and compared with the computed
 * value of :root's variables, never with hard-coded rgb strings. The last
 * test runs the static css checks (css-colors, button block and classes).
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Repo, Ticket } from "@fox/shared";
import type { Locator, Page } from "playwright";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import { ASSETS, colorProblems } from "../../hub/test/css-colors.ts";
import {
	checkButtonClasses,
	checkButtonStyles,
} from "../../hub/test/web-rules.ts";
import { moveLabel } from "../../hub/web/src/ticket-util.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, ownerHeaders } from "./fixtures/access.ts";
import { buildWeb, closeBrowser, webDirs } from "./fixtures/browser.ts";
import { startHub, type TestHub } from "./fixtures/hub.ts";
import { colorOf } from "./fixtures/tag.ts";
import {
	button,
	openTicket,
	pairedPage,
	ticketDetail,
} from "./fixtures/tickets-ui.ts";
import { eventually } from "./fixtures/usage.ts";
import { gitRepo, sleep, tamperTicket, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SESSION = "0123abcd-0000-4000-8000-000000000001";

let tmp: string;
let repo: string;
let dbPath: string;
let tickets: TicketStore;
let hub: TestHub | undefined;
let runner: Runner | undefined;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;
let paths: RunnerPaths;

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-fox110-"));
	repo = await gitRepo(join(tmp, "repo"));
	const repos: Repo[] = [{ name: repo, path: repo }];
	web = await webDirs();
	const built = buildWeb(web);
	const runners = new RunnerStore(join(tmp, "hub.db"));
	paths = { configDir: join(tmp, "nova-config"), stateDir: join(tmp, "nova") };
	await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
	await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
	await writeFile(
		join(paths.stateDir, "settings.json"),
		JSON.stringify({ autoStart: false }),
		{ mode: 0o600 },
	);
	runners.add(
		(await loadOrCreateRunnerKey(paths.configDir)).pub,
		"NOVA",
		"nova",
	);
	dbPath = join(tmp, "tickets.db");
	tickets = new TicketStore(dbPath, undefined, repos);
	hub = await startHub({ web, runners, tickets, repos, log: () => {} });
	runner = new Runner({
		paths,
		hubUrl: `${hub.base}/runner/ws`,
		hubHeaders: async () => ({
			"Cf-Access-Jwt-Assertion": await jwt(
				{ common_name: "runner.access" },
				"aud-runner",
			),
		}),
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: () => {},
		slashProbeTimeoutMs: 1500,
		selfCheckIntervalMs: 3600_000,
		quotaProbeIdleMs: 3600_000,
	});
	await runner.start();
	const relay = hub.relay;
	await waitFor(
		() => relay.runnerState("nova").autoStart !== undefined,
		"NOVA online and reported",
	);
	await built;
});

after(async () => {
	const a = await made?.catch(() => undefined);
	await a?.context.close().catch(() => {});
	await closeBrowser();
	await runner?.stop();
	hub?.made.close();
	hub?.server.close();
	if (tmp) await rm(tmp, { recursive: true, force: true });
	if (web) await rm(web.distDir, { recursive: true, force: true });
});

const getPage = pairedPage(
	() => hub?.http ?? "",
	ownerHeaders,
	() => controlSocket(paths),
);
let made: ReturnType<typeof getPage> | undefined;

/** A browser test on the paired page; no page errors (CSP included) at its end. */
const btest = (name: string, fn: (page: Page) => Promise<void>) =>
	test(name, async () => {
		made ??= getPage();
		const a = await made;
		await getPage();
		await fn(a.page);
		await sleep(100);
		assert.deepEqual(a.errors, []);
	});

/** A ticket in the hub's store; `f` then rewrites it behind the hub's back. */
function addTicket(title: string, f?: (t: Ticket) => void): number {
	const id = tickets.create(
		{
			title,
			repo,
			story: `As the owner I want ${title}.`,
			acceptance: ["Given a, Then b", "Given c, Then d"],
		},
		"user",
	).id;
	if (f) tamperTicket(dbPath, id, f);
	return id;
}

// ---- colours, read in the page ----

type Rgba = [number, number, number, number];

/** Page script: `rgba(c)` → sRGB bytes of the CSS colour `c` (alpha 0..255), drawn on a 1x1 canvas. */
const RGBA_FN = `(() => {
	const cv = document.createElement("canvas");
	cv.width = cv.height = 1;
	const x = cv.getContext("2d", { willReadFrequently: true });
	return (...layers) => {
		x.clearRect(0, 0, 1, 1);
		for (const c of layers) {
			x.fillStyle = "#000";
			x.fillStyle = c;
			x.fillRect(0, 0, 1, 1);
		}
		return [...x.getImageData(0, 0, 1, 1).data];
	};
})()`;

/** sRGB bytes of `colors` painted over each other in order (one colour: just it). */
const rgba = (page: Page, ...colors: string[]) =>
	page.evaluate(`${RGBA_FN}(...${JSON.stringify(colors)})`) as Promise<Rgba>;

/** Computed style props of `l`. */
const styleOf = (l: Locator, props: string[]) =>
	l.evaluate((e, ps) => {
		const s = getComputedStyle(e);
		return Object.fromEntries(
			ps.map((p) => [p, s.getPropertyValue(p)]),
		) as Record<string, string>;
	}, props);

const near = (a: Rgba, b: Rgba, d = 2) =>
	a.every((v, i) => Math.abs(v - b[i]) <= d);

function luminance([r, g, b]: Rgba) {
	const lin = (v: number) => {
		const c = v / 255;
		return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
	};
	return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}
function contrast(a: Rgba, b: Rgba) {
	const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return (hi + 0.05) / (lo + 0.05);
}
/** HSL hue in degrees. */
function hue([r, g, b]: Rgba) {
	const max = Math.max(r, g, b);
	const min = Math.min(r, g, b);
	const d = max - min;
	if (d === 0) return Number.NaN;
	const h =
		max === r
			? ((g - b) / d) % 6
			: max === g
				? (b - r) / d + 2
				: (r - g) / d + 4;
	return (h * 60 + 360) % 360;
}
const hueGap = (a: number, b: number) => {
	const d = Math.abs(a - b) % 360;
	return d > 180 ? 360 - d : d;
};

/** Moves the mouse off every button (top left corner of the page). */
const unhover = (page: Page) => page.mouse.move(1, 1);

// ---- AC1: primary buttons readable ----

btest(
	"every visible primary button on each tab (and a draft's Approve in the ticket detail) has text-to-background contrast ≥ 4.5:1 [FOX-110 AC1]",
	async (page) => {
		const draft = addTicket("primary contrast");
		await unhover(page);
		const seen: string[] = [];
		const bad: string[] = [];
		const check = async (where: string) => {
			await sleep(300);
			const buttons = page.locator("button.primary:visible");
			for (const b of await buttons.all()) {
				const s = await styleOf(b, ["color", "background-color"]);
				const fg = await rgba(page, s.color);
				const bg = await rgba(page, s["background-color"]);
				const name = `${where}: ${((await b.textContent()) ?? "").trim()}`;
				seen.push(name);
				if (bg[3] !== 255) {
					bad.push(`${name}: background not solid (${s["background-color"]})`);
					continue;
				}
				const c = contrast(fg, bg);
				if (c < 4.5)
					bad.push(
						`${name}: ${c.toFixed(2)}:1 (${s.color} on ${s["background-color"]})`,
					);
			}
		};
		for (const tab of ["Chat", "Tickets", "Runners", "Daily tests", "Usage"]) {
			await page
				.locator("nav.tabs")
				.getByRole("button", { name: tab, exact: true })
				.click();
			await unhover(page);
			await check(tab);
		}
		await openTicket(page, draft);
		await unhover(page);
		await check("ticket detail");
		assert.ok(
			seen.some((s) => s.startsWith("ticket detail")),
			`a primary button in the draft's detail (seen: ${seen.join(" | ")})`,
		);
		assert.ok(seen.length >= 3, `primary buttons found: ${seen.join(" | ")}`);
		assert.deepEqual(bad, []);
	},
);

// ---- AC2: default buttons are ghosts ----

btest(
	"a default button (a draft's Edit) is transparent with a border > 0 until hovered, then shows an opaque faint background [FOX-110 AC2]",
	async (page) => {
		const id = addTicket("ghost button");
		await openTicket(page, id);
		const edit = button(ticketDetail(page), "Edit");
		await edit.waitFor();
		assert.equal(
			await edit.evaluate((b) => b.className),
			"",
			"Edit carries no variant class",
		);
		await unhover(page);
		await eventually(async () => {
			const s = await styleOf(edit, ["background-color", "border-top-width"]);
			const bg = await rgba(page, s["background-color"]);
			assert.equal(
				bg[3],
				0,
				`not hovered: transparent (${s["background-color"]})`,
			);
			assert.ok(
				Number.parseFloat(s["border-top-width"]) > 0,
				`border width > 0 (${s["border-top-width"]})`,
			);
		}, 2000);
		await edit.hover();
		await eventually(async () => {
			const s = await styleOf(edit, ["background-color"]);
			const bg = await rgba(page, s["background-color"]);
			assert.equal(bg[3], 255, `hovered: opaque (${s["background-color"]})`);
			const panel = await rgba(page, await colorOf(page, "--bg"));
			assert.ok(
				!near(bg, panel, 0),
				"hovered: a tint, not the page background",
			);
		}, 2000);
		await unhover(page);
	},
);

// ---- AC3: keyboard focus ring ----

btest(
	"a button focused with Tab shows the page's own :focus-visible outline (width > 0, a style set by app.css, not the browser's auto ring); a mouse click shows none [FOX-110 AC3]",
	async (page) => {
		const id = addTicket("focus ring");
		await openTicket(page, id);
		await page.locator("body").click({ position: { x: 1, y: 1 } });
		let focused: Record<string, string> | undefined;
		for (let i = 0; i < 60 && !focused; i++) {
			await page.keyboard.press("Tab");
			focused = await page.evaluate(() => {
				let a: Element | null = document.activeElement;
				while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
				if (!(a instanceof HTMLButtonElement)) return undefined;
				const s = getComputedStyle(a);
				return {
					text: (a.textContent ?? "").trim(),
					visible: String(a.matches(":focus-visible")),
					width: s.outlineWidth,
					style: s.outlineStyle,
				};
			});
		}
		assert.ok(focused, "Tab reaches a button");
		assert.equal(
			focused.visible,
			"true",
			`${focused.text} matches :focus-visible`,
		);
		assert.ok(
			Number.parseFloat(focused.width) > 0,
			`${focused.text}: outline width ${focused.width}`,
		);
		assert.ok(
			!["none", "auto"].includes(focused.style),
			`${focused.text}: outline style ${focused.style} (app.css's ring, not none or the UA's auto)`,
		);

		const tab = page
			.locator("nav.tabs")
			.getByRole("button", { name: "Tickets", exact: true });
		await tab.click();
		const clicked = await page.evaluate(() => {
			const a = document.activeElement;
			if (!(a instanceof HTMLButtonElement)) return undefined;
			const s = getComputedStyle(a);
			return {
				text: (a.textContent ?? "").trim(),
				visible: String(a.matches(":focus-visible")),
				width: s.outlineWidth,
				style: s.outlineStyle,
			};
		});
		if (clicked) {
			assert.equal(
				clicked.visible,
				"false",
				`${clicked.text}: no :focus-visible after a click`,
			);
			assert.ok(
				clicked.style === "none" || Number.parseFloat(clicked.width) === 0,
				`${clicked.text}: no outline after a click (${clicked.style} ${clicked.width})`,
			);
		}
	},
);

// ---- AC4: danger buttons ----

btest(
	"a danger button (Cancel ticket's confirm) is transparent with --bad border and text until hovered, then shows a faint tint of --bad [FOX-110 AC4]",
	async (page) => {
		const id = addTicket("danger button");
		await openTicket(page, id);
		await button(ticketDetail(page), moveLabel("draft", "cancelled")).click();
		const yes = ticketDetail(page).locator("fox-confirm button.danger");
		await yes.waitFor();
		const bad = await rgba(page, await colorOf(page, "--bad"));
		const bg = await colorOf(page, "--bg");
		await unhover(page);
		await eventually(async () => {
			const s = await styleOf(yes, [
				"background-color",
				"border-top-color",
				"color",
			]);
			assert.equal(
				(await rgba(page, s["background-color"]))[3],
				0,
				`not hovered: transparent (${s["background-color"]})`,
			);
			assert.ok(
				near(await rgba(page, s["border-top-color"]), bad),
				`border colour ${s["border-top-color"]} is --bad`,
			);
			assert.ok(
				near(await rgba(page, s.color), bad),
				`text colour ${s.color} is --bad`,
			);
		}, 2000);
		await yes.hover();
		await eventually(async () => {
			const s = await styleOf(yes, ["background-color"]);
			const own = await rgba(page, s["background-color"]);
			assert.ok(
				own[3] > 0,
				`hovered: not transparent (${s["background-color"]})`,
			);
			// As the owner sees it: the tint over the page background.
			const seen = await rgba(page, bg, s["background-color"]);
			const plain = await rgba(page, bg);
			assert.ok(
				!near(seen, plain, 1),
				"hovered: differs from the page background",
			);
			assert.ok(
				hueGap(hue(seen), hue(bad)) <= 25,
				`hovered tint's hue ${hue(seen).toFixed(0)}° near --bad's ${hue(bad).toFixed(0)}°`,
			);
			assert.ok(
				luminance(seen) < luminance(bad),
				"a faint tint: darker than --bad itself",
			);
		}, 2000);
		await page.keyboard.press("Escape");
		await unhover(page);
	},
);

// ---- AC5 / AC6: the detail as section cards ----

type Card = {
	heading: string;
	top: number;
	bottom: number;
	background: string;
	sibling: boolean;
};

/** Page script: `headingOf(section)`, the text of its own first heading (h1–h6 or header), "" for none. Strings: tsx would wrap inner arrows in __name. */
const HEADING_OF = `const headingOf = (s) =>
	[...s.querySelectorAll("h1, h2, h3, h4, h5, h6, header")]
		.find((h) => h.closest("section") === s)?.textContent?.trim() ?? "";`;

/** The detail's `section` cards: heading text, box and background, in DOM order. */
const cardsOf = (page: Page) =>
	page.evaluate(`(() => {
		const d = document.querySelector("fox-app main > fox-tickets fox-ticket-detail");
		${HEADING_OF}
		const all = [...d.querySelectorAll("section")].filter((s) => s.checkVisibility());
		const story = all.find((s) => headingOf(s).toLowerCase().startsWith("story"));
		return all.map((s) => {
			const r = s.getBoundingClientRect();
			return {
				heading: headingOf(s),
				top: r.top,
				bottom: r.bottom,
				background: getComputedStyle(s).backgroundColor,
				sibling: story !== undefined && s.parentElement === story.parentElement,
			};
		});
	})()`) as Promise<Card[]>;

const cardNamed = (cards: Card[], name: string) =>
	cards.find((c) => c.heading.toLowerCase().startsWith(name.toLowerCase()));

btest(
	"a ticket with decisions, follow-ups, a session and a log: Story, Acceptance criteria, Tests, Decisions, Follow-ups, Actions, Session and Log each sit in a section with a heading and --panel background, ≥ 12px apart [FOX-110 AC5]",
	async (page) => {
		const id = addTicket("section cards", (t) => {
			const now = new Date().toISOString();
			t.decisions = [
				{
					id: "D1",
					at: now,
					by: SESSION,
					what: "Use cards",
					why: "Easier to read",
					reversible: true,
					review: "pending",
				},
			];
			t.followups = [
				{
					id: "F1",
					title: "Later",
					note: "Note it",
					kind: "existing",
					by: SESSION,
					createdAt: now,
				},
			];
			t.sessions = [SESSION];
		});
		tickets.setPriority(id, "high", "user");
		await openTicket(page, id);
		await ticketDetail(page).locator(".followup").first().waitFor();
		const cards = await cardsOf(page);
		const names = [
			"Story",
			"Acceptance criteria",
			"Tests",
			"Decisions",
			"Follow-ups",
			"Actions",
			"Session",
			"Log",
		];
		const missing = names.filter((n) => !cardNamed(cards, n));
		assert.deepEqual(
			missing,
			[],
			`sections by heading (found: ${cards.map((c) => c.heading).join(" | ") || "none"})`,
		);
		const panel = await rgba(page, await colorOf(page, "--panel"));
		for (const n of names) {
			const c = cardNamed(cards, n);
			assert.ok(c);
			assert.ok(
				near(await rgba(page, c.background), panel, 1),
				`${n}: background ${c.background} is --panel`,
			);
		}
		const stack = cards.filter((c) => c.sibling).sort((a, b) => a.top - b.top);
		assert.ok(stack.length >= names.length, "the cards are one stack");
		for (let i = 1; i < stack.length; i++)
			assert.ok(
				stack[i].top - stack[i - 1].bottom >= 12,
				`gap between "${stack[i - 1].heading}" and "${stack[i].heading}": ${(stack[i].top - stack[i - 1].bottom).toFixed(1)}px`,
			);
	},
);

/** The detail's buttons named `names`: is each inside the Actions section, and is that section before Story (DOM and on screen)? */
const actionsPlace = (page: Page, names: string[]) =>
	page.evaluate(`(() => {
		const d = document.querySelector("fox-app main > fox-tickets fox-ticket-detail");
		const ns = ${JSON.stringify(names)};
		${HEADING_OF}
		const sections = [...d.querySelectorAll("section")];
		const actions = sections.find((s) => headingOf(s).toLowerCase().startsWith("actions"));
		const story = sections.find((s) => headingOf(s).toLowerCase().startsWith("story"));
		const buttons = [...d.querySelectorAll("button")].filter((b) => b.checkVisibility());
		return {
			actions: actions !== undefined,
			story: story !== undefined,
			outside: ns.filter((n) => {
				const b = buttons.find((x) => (x.textContent ?? "").trim() === n);
				return !b || !actions?.contains(b);
			}),
			domBefore: actions !== undefined && story !== undefined &&
				(actions.compareDocumentPosition(story) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
			above: actions !== undefined && story !== undefined &&
				actions.getBoundingClientRect().top < story.getBoundingClientRect().top,
		};
	})()`) as Promise<{
		actions: boolean;
		story: boolean;
		outside: string[];
		domBefore: boolean;
		above: boolean;
	}>;

for (const [label, status, names] of [
	[
		"an approved (ready) ticket: Start, Back to draft and Cancel ticket",
		"ready",
		["Start", moveLabel("ready", "draft"), moveLabel("ready", "cancelled")],
	],
	[
		"an in-progress (running) ticket: Cancel ticket",
		"running",
		[moveLabel("running", "cancelled")],
	],
] as const)
	btest(
		`${label} are all in one Actions section, placed before the Story section [FOX-110 AC6]`,
		async (page) => {
			const id = addTicket(`actions first ${status}`, (t) => {
				t.status = status;
				if (status === "running") t.sessions = [SESSION];
			});
			await openTicket(page, id);
			await button(ticketDetail(page), names[names.length - 1]).waitFor();
			const p = await actionsPlace(page, [...names]);
			assert.ok(p.actions, "an Actions section");
			assert.ok(p.story, "a Story section");
			assert.deepEqual(p.outside, [], "every status action inside Actions");
			assert.ok(p.domBefore, "Actions comes before Story in the page");
			assert.ok(p.above, "Actions shows above Story");
			// Leave it where it does not count toward NOVA's limit.
			tamperTicket(dbPath, id, (t) => {
				t.status = "cancelled";
			});
		},
	);

// ---- AC7: the static css checks ----

test("the css under hub/web/assets has no colour literal outside :root, and button looks stay in app.css's button block with listed variants only [FOX-110 AC7]", async () => {
	assert.deepEqual(await colorProblems(ASSETS), []);
	assert.deepEqual(await checkButtonStyles(ROOT), []);
	assert.deepEqual(await checkButtonClasses(ROOT), []);
});
