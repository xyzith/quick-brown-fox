/**
 * FOX-130 in headless Chromium: the Repos tab as cards like the Runner
 * tab's `.runner-card`. The list (`#/repos`): one card per repo (border,
 * radius, the panel background), name with its tags (Unsigned, Deploys /
 * No deploy) on the first line, path and Git URL on lines of their own; a
 * click opens `#/repos/<name>`. The settings page: basic info in one card,
 * the Deploy script in another; Save still signs. Narrow screens: no
 * horizontal scroll, long URLs wrap. Each test its own hub with one runner
 * the page is paired with (`fixtures/repo-world.ts`).
 */

import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import type { Locator, Page } from "playwright";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	repoAdded,
	repoListed,
	repoPage,
	repoRunner,
	repoSetup,
	repoTeardown,
	repoUnsigned,
	repoWorld,
} from "./fixtures/repo-world.ts";
import { waitFor } from "./fixtures/util.ts";

before(async () => {
	await repoSetup("fox-e2e-repo-cards-", { web: true });
});
afterEach(repoTeardown);
after(async () => {
	await closeBrowser();
});

const main = (page: Page) => page.locator("fox-app main");
const cardOf = (page: Page, name: string) =>
	main(page).locator(`[data-repo="${name}"]`);
async function openReposTab(page: Page) {
	await page
		.locator("nav.tabs")
		.getByRole("button", { name: "Repos", exact: true })
		.click();
}

/** Does `el` look like a `.runner-card`: a border, rounded corners, `--panel` behind it. */
async function looksLikeCard(el: Locator) {
	return el.evaluate((e) => {
		const probe = document.createElement("div");
		probe.style.background = "var(--panel)";
		document.body.append(probe);
		const panel = getComputedStyle(probe).backgroundColor;
		probe.remove();
		const s = getComputedStyle(e);
		return {
			border: Number.parseFloat(s.borderTopWidth),
			radius: Number.parseFloat(s.borderTopLeftRadius),
			background: s.backgroundColor,
			panel,
		};
	});
}

function assertCardLook(
	look: Awaited<ReturnType<typeof looksLikeCard>>,
	what: string,
) {
	assert.ok(look.border > 0, `${what}: has a border (${look.border}px)`);
	assert.ok(look.radius > 0, `${what}: rounded (${look.radius}px)`);
	assert.equal(look.background, look.panel, `${what}: panel background`);
}

/** The bounding box of the deepest element in `card` whose text holds `text`. */
async function boxOfText(card: Locator, text: string) {
	return card.evaluate((root, t) => {
		// No inner functions: tsx's __name helper does not exist in the page.
		if (!(root.textContent ?? "").includes(t)) return undefined;
		let best: Element = root;
		for (;;) {
			const next = [...best.children].find((c) =>
				(c.textContent ?? "").includes(t),
			);
			if (!next) break;
			best = next;
		}
		const r = best.getBoundingClientRect();
		return {
			top: r.top,
			bottom: r.bottom,
			tag: best.tagName,
			same: best === root,
		};
	}, text);
}

/** How many line boxes the text node holding `text` in `card` takes. */
async function linesOfText(card: Locator, text: string) {
	return card.evaluate((root, t) => {
		const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
		for (let n = w.nextNode(); n; n = w.nextNode()) {
			if (!(n.textContent ?? "").includes(t)) continue;
			const range = document.createRange();
			range.selectNodeContents(n);
			const tops = new Set(
				[...range.getClientRects()].map((r) => Math.round(r.top)),
			);
			return tops.size;
		}
		return 0;
	}, text);
}

/** The nearest ancestor of `el` (not `el` itself) that looks like a card, marked with `data-card-probe`. */
async function cardAround(el: Locator, mark: string) {
	return el.evaluate((e, m) => {
		const probe = document.createElement("div");
		probe.style.background = "var(--panel)";
		document.body.append(probe);
		const panel = getComputedStyle(probe).backgroundColor;
		probe.remove();
		let p: Element | null = e.parentElement;
		while (p) {
			const s = getComputedStyle(p);
			if (
				Number.parseFloat(s.borderTopWidth) > 0 &&
				Number.parseFloat(s.borderTopLeftRadius) > 0 &&
				s.backgroundColor === panel
			) {
				p.setAttribute("data-card-probe", m);
				return true;
			}
			p =
				p.parentElement ??
				((p.getRootNode() as ShadowRoot).host as Element | undefined) ??
				null;
		}
		return false;
	}, mark);
}

async function noHorizontalScroll(page: Page, what: string) {
	const s = await page.evaluate(() => ({
		scroll: document.documentElement.scrollWidth,
		client: document.documentElement.clientWidth,
	}));
	assert.ok(
		s.scroll <= s.client,
		`${what}: no horizontal scroll (scrollWidth ${s.scroll} > clientWidth ${s.client})`,
	);
}

async function rightEdge(el: Locator) {
	return el.evaluate((e) => e.getBoundingClientRect().right);
}

const A = { name: "alpha-app", path: "work/alpha-app" };
const B = { name: "beta-app", path: "work/beta-app" };

describe("the Repos tab's cards (FOX-130)", () => {
	test("each repo is a card with a border, rounded corners and the panel background; name, path and Git URL on lines of their own [FOX-130 AC1]", async () => {
		const w = await repoWorld();
		await repoAdded(w, { ...A, url: w.up });
		await repoAdded(w, { ...B, url: `${w.up}-b` });
		await repoRunner(w);
		const page = await repoPage(w);
		await openReposTab(page);
		for (const r of [
			{ ...A, url: w.up },
			{ ...B, url: `${w.up}-b` },
		]) {
			const card = cardOf(page, r.name);
			await card.waitFor();
			assertCardLook(await looksLikeCard(card), r.name);
			const name = await boxOfText(card, r.name);
			const path = await boxOfText(card, r.path);
			const url = await boxOfText(card, r.url);
			assert.ok(name && path && url, `${r.name}: all three shown`);
			for (const [what, x] of Object.entries({ name, path, url }))
				assert.ok(!x.same, `${r.name}: ${what} in an element of its own`);
			const boxes = [name, path, url].sort((a, b) => a.top - b.top);
			for (let i = 1; i < boxes.length; i++)
				assert.ok(
					boxes[i].top >= boxes[i - 1].bottom - 0.5,
					`${r.name}: name, path and URL on separate lines (${JSON.stringify(boxes)})`,
				);
		}
		// One column, like the Runner tab: B's card is below A's.
		const a = await cardOf(page, A.name).boundingBox();
		const b = await cardOf(page, B.name).boundingBox();
		assert.ok(a && b && b.y >= a.y + a.height - 0.5, "cards stacked");
	});

	test("an imported, unsigned repo's card has an Unsigned tag next to its name [FOX-130 AC2]", async () => {
		const w = await repoWorld();
		repoUnsigned(w, { ...A, url: w.up });
		await repoAdded(w, { ...B, url: w.up });
		await repoRunner(w);
		const page = await repoPage(w);
		await openReposTab(page);
		const card = cardOf(page, A.name);
		await card.waitFor();
		const tag = card.getByText("Unsigned", { exact: true });
		assert.equal(await tag.count(), 1, "one Unsigned tag");
		const t = await tag.boundingBox();
		const n = await boxOfText(card, A.name);
		assert.ok(t && n, "tag and name shown");
		assert.ok(
			t.y < n.bottom && t.y + t.height > n.top,
			"the tag is on the name's line",
		);
		await cardOf(page, B.name).waitFor();
		assert.equal(
			await cardOf(page, B.name).getByText("Unsigned", { exact: true }).count(),
			0,
			"a signed repo has none",
		);
	});

	test("a repo with a deploy script says Deploys, one without says No deploy [FOX-130 AC3]", async () => {
		const w = await repoWorld();
		await repoAdded(w, { ...A, url: w.up, deploy: "echo deploy\n" });
		await repoAdded(w, { ...B, url: w.up });
		await repoRunner(w);
		const page = await repoPage(w);
		await openReposTab(page);
		const a = cardOf(page, A.name);
		const b = cardOf(page, B.name);
		await a.waitFor();
		await b.waitFor();
		assert.equal(await a.getByText("Deploys", { exact: true }).count(), 1);
		assert.equal(await a.getByText("No deploy", { exact: true }).count(), 0);
		assert.equal(await b.getByText("No deploy", { exact: true }).count(), 1);
		assert.equal(await b.getByText("Deploys", { exact: true }).count(), 0);
	});

	test("clicking a repo card opens #/repos/<name> [FOX-130 AC4]", async () => {
		const w = await repoWorld();
		await repoAdded(w, { ...A, url: w.up });
		await repoAdded(w, { ...B, url: w.up });
		await repoRunner(w);
		const page = await repoPage(w);
		await openReposTab(page);
		const card = cardOf(page, B.name);
		await card.waitFor();
		assertCardLook(await looksLikeCard(card), B.name);
		await card.click();
		await waitFor(
			() => new URL(page.url()).hash === `#/repos/${B.name}`,
			"hash is the repo's settings",
		);
		const url = main(page).getByLabel("Git URL", { exact: true });
		await url.waitFor();
		assert.equal(await url.inputValue(), w.up);
	});

	test("a repo's settings page: basic info (name, read-only path, Git URL) in one card, the Deploy script in another; Save signs and stores [FOX-130 AC5]", async () => {
		const w = await repoWorld();
		await repoAdded(w, { ...A, url: w.up, deploy: "echo v1\n" });
		await repoRunner(w);
		const page = await repoPage(w);
		await page.goto(`/admin#/repos/${A.name}`);
		const url = main(page).getByLabel("Git URL", { exact: true });
		await url.waitFor();
		const script = main(page).getByLabel("Deploy script", { exact: true });
		assert.ok(await cardAround(url, "basic"), "the Git URL is in a card");
		assert.ok(await cardAround(script, "deploy"), "the script is in a card");
		const basic = main(page).locator('[data-card-probe="basic"]');
		const deploy = main(page).locator('[data-card-probe="deploy"]');
		assert.equal(await basic.count(), 1);
		assert.equal(await deploy.count(), 1, "two different cards");
		const basicText = (await basic.textContent()) ?? "";
		assert.ok(basicText.includes(A.name), "name in the basic card");
		assert.ok(basicText.includes(A.path), "path in the basic card");
		assert.equal(
			await basic.locator("textarea").count(),
			0,
			"no script in the basic card",
		);
		assert.equal(
			await deploy.getByLabel("Git URL", { exact: true }).count(),
			0,
			"no URL in the deploy card",
		);
		for (const v of await main(page)
			.locator("input:not([readonly]):not([disabled])")
			.evaluateAll((is) => is.map((i) => (i as HTMLInputElement).value)))
			assert.notEqual(v, A.path, "the path is not editable");

		await url.fill(`${w.up}-moved`);
		await script.fill("echo v2\n");
		await main(page).getByRole("button", { name: "Save", exact: true }).click();
		await waitFor(
			async () => /v2/.test((await repoListed(w, A.name))?.deploy ?? ""),
			"saved",
		);
		const saved = await repoListed(w, A.name);
		assert.equal(saved?.url, `${w.up}-moved`);
		assert.equal(saved?.signed, true, "signed by the page");
	});

	test("a very long Git URL at 375px: list and settings page stay inside the screen, no horizontal scroll, the URL wraps [FOX-130 AC6]", async () => {
		const w = await repoWorld();
		const long = `https://git.example.invalid/${"x".repeat(200)}.git`;
		await repoAdded(w, { ...A, url: long, deploy: "echo hi\n" });
		await repoAdded(w, { ...B, url: w.up });
		await repoRunner(w);
		const page = await repoPage(w);
		await page.setViewportSize({ width: 375, height: 800 });
		await openReposTab(page);
		const card = cardOf(page, A.name);
		await card.waitFor();
		await cardOf(page, B.name).waitFor();
		await noHorizontalScroll(page, "list");
		for (const n of [A.name, B.name]) {
			const r = await rightEdge(cardOf(page, n));
			assert.ok(r <= 375, `${n}'s card ends at ${r} > 375`);
		}
		assert.ok(
			(await linesOfText(card, long)) > 1,
			"the long URL wraps onto more than one line",
		);
		const ub = await boxOfText(card, long);
		const nb = await boxOfText(card, A.name);
		assert.ok(
			ub && nb && !ub.same && ub.bottom - ub.top > (nb.bottom - nb.top) * 1.5,
			`the URL's element is taller than one line (${JSON.stringify({ ub, nb })})`,
		);

		await card.click();
		const url = main(page).getByLabel("Git URL", { exact: true });
		await url.waitFor();
		assert.equal(await url.inputValue(), long);
		await noHorizontalScroll(page, "settings page");
		const script = main(page).getByLabel("Deploy script", { exact: true });
		assert.ok(await cardAround(url, "basic"), "the Git URL is in a card");
		assert.ok(await cardAround(script, "deploy"), "the script is in a card");
		for (const m of ["basic", "deploy"]) {
			const r = await rightEdge(
				main(page).locator(`[data-card-probe="${m}"]`).first(),
			);
			assert.ok(r <= 375, `${m} card ends at ${r} > 375`);
		}
		for (const [what, el] of Object.entries({ url, script })) {
			const r = await rightEdge(el);
			assert.ok(r <= 375, `${what} ends at ${r} > 375`);
		}
	});
});
