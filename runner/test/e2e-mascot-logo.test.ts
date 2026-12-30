/**
 * FOX-318: the header's logo shows and hides Brom Fox, the theme button only
 * changes colours and background. Each test its own hub, runner and paired
 * page (a fresh browser profile) in headless Chromium. The mouse stays in the
 * header, away from her place at the bottom right: she would flee from it.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, afterEach, before, test } from "node:test";
import type { Page, Request } from "playwright";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	type RepoWorld,
	repoPage,
	repoReady,
	repoRunner,
	repoSetup,
	repoTeardown,
	repoUnsigned,
	repoWorld,
} from "./fixtures/repo-world.ts";
import { reloadTickets, ticketRow } from "./fixtures/tickets-ui.ts";
import { waitFor } from "./fixtures/util.ts";

const OPTS = { timeout: 120_000 };
const REPO = { name: "other-repo", path: "work/other-repo" };
const WIDTH = 1280;
/** A lap of the page takes her several seconds. */
const LAP_MS = 40_000;

before(() => repoSetup("fox-e2e-logo-", { web: true }));
afterEach(repoTeardown);
after(() => closeBrowser());

/** A world with one ready ticket that nothing starts by itself, and its page. */
async function openPage() {
	const w = await repoWorld();
	repoUnsigned(w, REPO);
	await writeFile(
		join(w.paths.stateDir, "settings.json"),
		JSON.stringify({ autoStart: false }),
		{ mode: 0o600 },
	);
	await repoRunner(w);
	const ticket = await repoReady(w, "A ticket to start", REPO.name);
	const page = await repoPage(w);
	await page.setViewportSize({ width: WIDTH, height: 720 });
	assert.doesNotMatch(
		(await logo(page).getAttribute("class")) ?? "",
		/\btheme\b/,
		"the header's first button is the logo, not the theme button",
	);
	return { w, page, ticket };
}

/** The header's first button. */
const logo = (page: Page) => page.locator("header button").first();
const themeSwitch = (page: Page) => page.locator("header button.theme");
/** The old title, where it can be read on screen. */
const title = (page: Page) =>
	page
		.locator("header")
		.getByText(/Quick Brown Fox/i)
		.filter({ visible: true });
const mascot = (page: Page) => page.locator("fox-mascot .mascot");
/** The picture of her pose. */
const standing = (page: Page) =>
	mascot(page).locator("img").filter({ visible: true }).first();
const running = (page: Page) => page.locator("fox-mascot .mascot-run");
const pressed = (page: Page) => logo(page).getAttribute("aria-pressed");

/** What the theme decides, as painted. */
const look = (page: Page) =>
	page.evaluate(() => {
		const { backgroundColor, backgroundImage, color } = getComputedStyle(
			document.body,
		);
		const theme = document.documentElement.dataset.theme ?? "plain";
		return { theme, backgroundColor, backgroundImage, color };
	});

/** Until the page has asked the hub for nothing for half a second. */
async function settled(page: Page) {
	const open = new Set<Request>();
	let last = performance.now();
	const start = (r: Request) => {
		open.add(r);
		last = performance.now();
	};
	const end = (r: Request) => {
		open.delete(r);
		last = performance.now();
	};
	page.on("request", start);
	page.on("requestfinished", end);
	page.on("requestfailed", end);
	try {
		await waitFor(
			() => !open.size && performance.now() - last > 500,
			"the page's requests are answered",
		);
	} finally {
		page.off("request", start);
		page.off("requestfinished", end);
		page.off("requestfailed", end);
	}
}

async function show(page: Page) {
	assert.equal(await mascot(page).count(), 0, "she is hidden before the click");
	await logo(page).click();
	await standing(page).waitFor({ timeout: 10_000 });
	assert.equal(await pressed(page), "true");
}

async function hide(page: Page) {
	await logo(page).click();
	await mascot(page).waitFor({ state: "detached", timeout: 10_000 });
	assert.equal(await pressed(page), "false");
}

async function switchTheme(page: Page, to: "fox" | "plain") {
	await themeSwitch(page).click();
	assert.equal((await look(page)).theme, to);
}

const mark = (page: Page) => page.evaluate("window.foxSamePage = true");
const assertNotReloaded = async (page: Page) =>
	assert.equal(await page.evaluate("window.foxSamePage"), true, "same page");

interface Seen {
	/** Frames with and without her. */
	there: number;
	gone: number;
	/** Times she began to move, and how far left and right she got, px. */
	runs: number;
	left: number;
	right: number;
}

/** A string: tsx would put its own helper's name into a function with functions in it. */
const WATCH = `(() => {
	const seen = { there: 0, gone: 0, runs: 0, left: Infinity, right: 0 };
	window.foxSeen = seen;
	let moving = false;
	requestAnimationFrame(function frame() {
		if (window.foxSeen !== seen) return;
		if (document.querySelector("fox-mascot .mascot")) seen.there++;
		else seen.gone++;
		const run = document.querySelector("fox-mascot .mascot-run");
		if (run) {
			if (!moving) seen.runs++;
			const box = run.getBoundingClientRect();
			seen.left = Math.min(seen.left, box.left);
			seen.right = Math.max(seen.right, box.right);
		}
		moving = run !== null;
		requestAnimationFrame(frame);
	});
})()`;

/** Looks at her in every frame from now on; the function returned says what was seen. */
async function watchHer(page: Page) {
	await page.evaluate(WATCH);
	return () => page.evaluate("window.foxSeen") as Promise<Seen>;
}

/** The ticket runs, and the hub tells the page, as for any start. */
function startTicket(w: RepoWorld, id: number) {
	w.tickets.start(id, randomUUID(), "nova");
	w.relay.ticketChanged(id);
}

test(
	"the header starts with the logo, a named toggle button, and has no title text [FOX-318 AC1]",
	OPTS,
	async () => {
		const { page } = await openPage();
		const b = logo(page);
		const pictures = await b.evaluate((button) =>
			[button, ...button.querySelectorAll("*")].map((e) =>
				e instanceof HTMLImageElement
					? e.currentSrc
					: getComputedStyle(e).backgroundImage,
			),
		);
		assert.ok(
			pictures.some((p) => p.includes("app-any-192.png")),
			`the logo's picture: ${pictures.join(" ")}`,
		);
		assert.equal(await title(page).count(), 0);
		const x = (await b.boundingBox())?.x ?? Number.NaN;
		const others = await page
			.locator("header :is(a, button)")
			.evaluateAll((all) =>
				all
					.filter((e) => e.checkVisibility())
					.map((e) => e.getBoundingClientRect().x),
			);
		assert.equal(Math.min(...others), x, "nothing is left of the logo");

		assert.equal(await pressed(page), "false");
		assert.match(await b.ariaSnapshot(), /^- button "[^"]+"/);
		await show(page);
		assert.match(await b.ariaSnapshot(), /^- button "[^"]+" \[pressed\]/);
	},
);

test("the logo works from the keyboard [FOX-318 AC1]", OPTS, async () => {
	const { page } = await openPage();
	await logo(page).focus();
	await page.keyboard.press("Enter");
	await standing(page).waitFor({ timeout: 10_000 });
	assert.equal(await pressed(page), "true");
	await page.keyboard.press("Space");
	await mascot(page).waitFor({ state: "detached", timeout: 10_000 });
	assert.equal(await pressed(page), "false");
});

test(
	"the logo looks the same whether she is shown or hidden [FOX-318 AC1]",
	OPTS,
	async () => {
		const { page } = await openPage();
		const drawn = () =>
			logo(page).evaluate((button) =>
				[button, ...button.querySelectorAll("*")].map((e) => {
					const s = getComputedStyle(e);
					return [
						s.opacity,
						s.filter,
						s.backgroundColor,
						s.backgroundImage,
						s.borderStyle === "none" ? "" : s.borderColor,
						s.boxShadow,
						e instanceof HTMLImageElement ? e.currentSrc : "",
					];
				}),
			);
		// Clicked both times, so hover and focus are the same.
		await show(page);
		const on = await drawn();
		await hide(page);
		assert.deepEqual(await drawn(), on);
	},
);

test(
	"a phone's page shows neither logo, title nor mascot [FOX-318 AC1]",
	OPTS,
	async () => {
		const { page } = await openPage();
		await show(page);
		await page.setViewportSize({ width: 390, height: 800 });
		await mascot(page).waitFor({ state: "detached", timeout: 10_000 });
		assert.equal(await logo(page).isVisible(), false);
		assert.equal(await title(page).count(), 0);
	},
);

test(
	"a new browser gets the Plain theme, no mascot and none of her pictures [FOX-318 AC2]",
	OPTS,
	async () => {
		const { page: first } = await openPage();
		// A second page of the same profile, listened to from its first request.
		const page = await first.context().newPage();
		const pictures: string[] = [];
		page.on("request", (r) => {
			if (r.url().includes("/fox/")) pictures.push(r.url());
		});
		await page.goto("/admin");
		await page.locator("nav.tabs").waitFor();
		await settled(page);
		assert.equal((await look(page)).theme, "plain");
		assert.equal((await look(page)).backgroundImage, "none");
		assert.equal(await mascot(page).count(), 0);
		assert.equal(await pressed(page), "false");
		assert.deepEqual(pictures, []);
		// They are asked for only now, where this test would have seen it.
		await show(page);
		assert.ok(pictures.length > 0, "her pictures come from /fox/");
	},
);

test(
	"with the Fox theme kept from before, she is hidden until the logo is clicked [FOX-318 AC2]",
	OPTS,
	async () => {
		const { page } = await openPage();
		await page.evaluate('localStorage.setItem("fox.theme", "fox")');
		const pictures: string[] = [];
		page.on("request", (r) => {
			// The background is the theme's.
			if (/\/fox\/(?!bg-)/.test(r.url())) pictures.push(r.url());
		});
		await page.reload();
		await page.locator("nav.tabs").waitFor();
		await settled(page);
		assert.equal((await look(page)).theme, "fox");
		assert.equal(await mascot(page).count(), 0);
		assert.deepEqual(pictures, []);
		await show(page);
	},
);

test(
	"while she is hidden no ticket list is read for her [FOX-318 AC2]",
	OPTS,
	async () => {
		const { w, page, ticket } = await openPage();
		await settled(page);
		/** How often the page reads the list for one notice of the hub. */
		const reads = async () => {
			let n = 0;
			const count = (r: Request) => {
				if (new URL(r.url()).pathname === "/admin/api/tickets") n++;
			};
			page.on("request", count);
			w.relay.ticketChanged(ticket);
			await waitFor(() => n > 0, "the page reads the list");
			await settled(page);
			page.off("request", count);
			return n;
		};
		const hidden = await reads();
		await show(page);
		await settled(page);
		assert.equal(await reads(), hidden + 1, "one more, hers, once shown");
	},
);

test(
	"in the Plain theme the logo shows and hides her at once, colours unchanged [FOX-318 AC3]",
	OPTS,
	async () => {
		const { page } = await openPage();
		await mark(page);
		const plain = await look(page);
		assert.equal(plain.theme, "plain");
		assert.equal(plain.backgroundImage, "none");
		await show(page);
		assert.deepEqual(await look(page), plain);
		await hide(page);
		assert.deepEqual(await look(page), plain);
		await assertNotReloaded(page);
	},
);

test(
	"in the Fox theme the logo hides her and leaves colours and background [FOX-318 AC4]",
	OPTS,
	async () => {
		const { page } = await openPage();
		await switchTheme(page, "fox");
		await show(page);
		const fox = await look(page);
		assert.match(fox.backgroundImage, /bg-wide\.webp/);
		await mark(page);
		await hide(page);
		assert.deepEqual(await look(page), fox);
		await assertNotReloaded(page);
	},
);

test(
	"the theme button changes colours and background, never whether she is there [FOX-318 AC5]",
	OPTS,
	async () => {
		const { page } = await openPage();
		const plain = await look(page);
		/** To Fox and back, twice. */
		const thereAndBack = async () => {
			for (let i = 0; i < 2; i++) {
				await switchTheme(page, "fox");
				const fox = await look(page);
				assert.match(fox.backgroundImage, /bg-wide\.webp/);
				assert.notEqual(fox.backgroundColor, plain.backgroundColor);
				await settled(page);
				await switchTheme(page, "plain");
				assert.deepEqual(await look(page), plain);
				await settled(page);
			}
		};
		await show(page);
		let seen = await watchHer(page);
		await thereAndBack();
		const shown = await seen();
		assert.ok(shown.there > 0);
		assert.equal(shown.gone, 0, "she was there in every frame");
		assert.equal(await pressed(page), "true");
		await standing(page).waitFor({ timeout: 10_000 });

		await hide(page);
		seen = await watchHer(page);
		await thereAndBack();
		const hidden = await seen();
		assert.ok(hidden.gone > 0);
		assert.equal(hidden.there, 0, "she was there in no frame");
		assert.equal(await pressed(page), "false");
	},
);

test(
	"after a reload the theme is still Plain and she is still there, or hidden [FOX-318 AC6]",
	OPTS,
	async () => {
		const { page } = await openPage();
		await show(page);
		await page.reload();
		await standing(page).waitFor({ timeout: 10_000 });
		assert.equal(await pressed(page), "true");
		assert.equal((await look(page)).theme, "plain");
		assert.equal((await look(page)).backgroundImage, "none");
		await hide(page);
		await page.reload();
		await page.locator("nav.tabs").waitFor();
		await settled(page);
		assert.equal(await mascot(page).count(), 0);
		assert.equal(await pressed(page), "false");
	},
);

test(
	"in the Plain theme she runs one lap when a ticket starts, back to her place [FOX-318 AC7]",
	OPTS,
	async () => {
		const { w, page, ticket } = await openPage();
		await show(page);
		// She has read the list the start is compared with.
		await settled(page);
		assert.equal((await look(page)).theme, "plain");
		const place = await mascot(page).boundingBox();
		assert.ok(place);
		const seen = await watchHer(page);
		startTicket(w, ticket);
		await running(page).waitFor({ timeout: 10_000 });
		await running(page).waitFor({ state: "detached", timeout: LAP_MS });
		await standing(page).waitFor({ timeout: 10_000 });
		const lap = await seen();
		const said = JSON.stringify({ lap, place });
		assert.equal(lap.runs, 1, said);
		assert.ok(lap.right > WIDTH, `out at the right: ${said}`);
		assert.ok(lap.left < WIDTH / 4, `in again from the left: ${said}`);
		assert.deepEqual(await mascot(page).boundingBox(), place);
	},
);

test(
	"hidden with the logo, she does not come when a ticket starts [FOX-318 AC7]",
	OPTS,
	async () => {
		const { w, page, ticket } = await openPage();
		await show(page);
		await hide(page);
		await reloadTickets(page);
		await ticketRow(page, ticket).waitFor();
		await settled(page);
		const seen = await watchHer(page);
		startTicket(w, ticket);
		// The page got the news.
		await ticketRow(page, ticket)
			.filter({ hasText: "on NOVA" })
			.waitFor({ timeout: 10_000 });
		await settled(page);
		const { there, gone } = await seen();
		assert.ok(gone > 0);
		assert.equal(there, 0, "she was there in no frame");
	},
);
