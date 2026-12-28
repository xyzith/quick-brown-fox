/**
 * FOX-239 in headless Chromium: the repo tag, a repo's short name in a
 * colour of its own, first in the second line of a ticket's row and first in
 * the ticket detail's subtitle. Each test its own hub with one runner the
 * page is paired with (`fixtures/repo-world.ts`). Colours are compared as
 * painted: drawn on a 1x1 canvas over the page's background.
 */

import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import type { Locator, Page } from "playwright";
import { closeBrowser } from "./fixtures/browser.ts";
import { msToggle } from "./fixtures/multi-select.ts";
import {
	type RepoWorld,
	repoAdded,
	repoListed,
	repoPage,
	repoRunner,
	repoSetup,
	repoTeardown,
	repoTicket,
	repoWorld,
} from "./fixtures/repo-world.ts";
import { colorOf, tagsReady } from "./fixtures/tag.ts";
import {
	detailSub,
	openTicket,
	reloadTickets,
	ticketList,
	ticketRow,
} from "./fixtures/tickets-ui.ts";
import { waitFor } from "./fixtures/util.ts";

/** Each repo and its short name, in the criteria's order. */
const SHORT: readonly (readonly [string, string])[] = [
	["lantern", "LAN"],
	["eel-atlas", "EA"],
	["eel-docs", "ED"],
	["eel-docs-reef", "EDR"],
	["kibble", "KIB"],
];

before(async () => {
	await repoSetup("fox-e2e-repo-tag-", { web: true });
});
afterEach(repoTeardown);
after(async () => {
	await closeBrowser();
});

/** A draft of `repo`; its title does not name the repo. */
const draftOf = (w: RepoWorld, repo: string, title: string) =>
	w.tickets.create({ title, repo, story: "s", acceptance: ["works"] }, "user")
		.id;

/** The five repos listed, `each` drafts in every one, and the list open on All repos. */
async function world(each = 1) {
	const w = await repoWorld();
	for (const [name] of SHORT)
		await repoAdded(w, { name, url: w.up, path: `work/${name}` });
	const ids = new Map<string, number[]>(SHORT.map(([name]) => [name, []]));
	for (let i = 1; i <= each; i++)
		for (const [name] of SHORT)
			ids.get(name)?.push(draftOf(w, name, `Draft number ${i}`));
	await repoRunner(w);
	const page = await repoPage(w);
	await reloadTickets(page);
	const all = [...ids.values()].flat();
	for (const id of all) await ticketRow(page, id).waitFor();
	assert.equal(
		await ticketList(page)
			.locator(".ticket-filter select")
			.evaluate((s) => (s as HTMLSelectElement).selectedOptions[0]?.label),
		"All repos",
	);
	return { w, page, idsOf: (repo: string) => ids.get(repo) ?? [] };
}

/** The row's second line. */
const rowSub = (page: Page, id: number) =>
	ticketRow(page, id).locator("span.sub").first();
/** The first element in `sub`: where the repo tag goes. */
const firstIn = (sub: Locator) => sub.locator(":scope > :first-child");

const textOf = async (l: Locator) => ((await l.textContent()) ?? "").trim();

/** `sub` starts with the tag `short`, the status tag `status` right of it. */
async function startsWith(
	sub: Locator,
	short: string,
	status: string,
	what: string,
) {
	const tag = firstIn(sub);
	assert.equal(
		await textOf(tag),
		short,
		`${what}: the first element of the line is the repo tag`,
	);
	assert.equal(
		await tag.evaluate((e) => {
			let before = "";
			for (let n = e.previousSibling; n; n = n.previousSibling)
				before += n.textContent ?? "";
			return before.trim();
		}),
		"",
		`${what}: no text before the repo tag`,
	);
	const next = sub.locator(":scope > :nth-child(2)");
	assert.equal(await next.evaluate((e) => e.localName), "fox-tag", what);
	assert.equal(await textOf(next), status, `${what}: then the status tag`);
	const a = await tag.boundingBox();
	const b = await next.boundingBox();
	assert.ok(a && b && a.width > 0, `${what}: both tags are shown`);
	assert.ok(a.x + a.width <= b.x, `${what}: left of the status tag`);
	assert.ok(
		a.y < b.y + b.height && b.y < a.y + a.height,
		`${what}: on the status tag's line`,
	);
}

type Rgb = [number, number, number];
interface Look {
	/** As computed, to compare one tag with another. */
	css: { color: string; background: string };
	/** As painted over the page's background. */
	color: Rgb;
	background: Rgb;
	/** The background's own alpha, 0..255. */
	alpha: number;
	border: { style: string; width: string; alpha: number }[];
}

/** sRGB bytes and alpha of `color`, drawn over `under` when given. */
const paint = (page: Page, color: string, under?: string) =>
	page.evaluate(
		([c, u]) => {
			const x = new OffscreenCanvas(1, 1).getContext(
				"2d",
			) as OffscreenCanvasRenderingContext2D;
			for (const f of [u, c]) {
				if (!f) continue;
				if (!CSS.supports("color", f)) throw new Error(`not a colour: ${f}`);
				x.fillStyle = f;
				x.fillRect(0, 0, 1, 1);
			}
			return [...x.getImageData(0, 0, 1, 1).data];
		},
		[color, under] as const,
	);

async function paintedLook(page: Page, tag: Locator): Promise<Look> {
	await tagsReady(page);
	const css = await tag.evaluate((e) => {
		const s = getComputedStyle(e);
		return {
			color: s.color,
			background: s.backgroundColor,
			border: ["top", "right", "bottom", "left"].map((side) => ({
				style: s.getPropertyValue(`border-${side}-style`),
				width: s.getPropertyValue(`border-${side}-width`),
				color: s.getPropertyValue(`border-${side}-color`),
			})),
		};
	});
	const under = await colorOf(page, "--bg");
	const over = async (c: string) =>
		(await paint(page, c, under)).slice(0, 3) as Rgb;
	const border: Look["border"] = [];
	for (const b of css.border)
		border.push({
			style: b.style,
			width: b.width,
			alpha: (await paint(page, b.color))[3] ?? 0,
		});
	return {
		css: { color: css.color, background: css.background },
		color: await over(css.color),
		background: await over(css.background),
		alpha: (await paint(page, css.background))[3] ?? 0,
		border,
	};
}

const distance = (a: Rgb, b: Rgb) =>
	Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
/** How far from grey: 0 for equal R, G and B. */
const spread = (c: Rgb) => Math.max(...c) - Math.min(...c);
const GREY = 16;

describe("the repo tag on tickets (FOX-239)", () => {
	test("with All repos, each row's second line starts with its repo's short name, left of the status tag: LAN, EA, ED, EDR, KIB [FOX-239 AC1]", async () => {
		const { page, idsOf } = await world();
		for (const [repo, short] of SHORT)
			await startsWith(rowSub(page, idsOf(repo)[0]), short, "Draft", repo);
	});

	test("five repos have five colours, the tickets of one repo share one, on a pale background with no border [FOX-239 AC2]", async () => {
		const { page, idsOf } = await world(2);
		const looks: { repo: string; look: Look }[] = [];
		for (const [repo, short] of SHORT) {
			const [one, two] = idsOf(repo);
			for (const id of [one, two])
				assert.equal(
					await textOf(firstIn(rowSub(page, id))),
					short,
					`${repo}: the row has its repo tag`,
				);
			const look = await paintedLook(page, firstIn(rowSub(page, one)));
			assert.deepEqual(
				(await paintedLook(page, firstIn(rowSub(page, two)))).css,
				look.css,
				`${repo}: both tickets have the same colours`,
			);
			looks.push({ repo, look });
		}
		const under = (await paint(page, await colorOf(page, "--bg"))).slice(
			0,
			3,
		) as Rgb;
		for (const { repo, look } of looks) {
			const said = `${repo}: ${JSON.stringify(look)}`;
			assert.ok(look.alpha > 0, `a background, not transparent: ${said}`);
			assert.ok(
				distance(look.background, under) >= 8,
				`the background shows on the page: ${said}`,
			);
			assert.ok(
				spread(look.background) <= 90,
				`a pale background, no strong colour: ${said}`,
			);
			assert.ok(
				distance(look.background, look.color) >= 100,
				`the text stands out from the background: ${said}`,
			);
			for (const b of look.border)
				assert.ok(
					b.style === "none" || Number.parseFloat(b.width) === 0 || !b.alpha,
					`no visible border: ${said}`,
				);
		}
		for (const [i, a] of looks.entries())
			for (const b of looks.slice(i + 1))
				assert.ok(
					Math.max(
						distance(a.look.color, b.look.color),
						distance(a.look.background, b.look.background),
					) >= 24,
					`${a.repo} and ${b.repo} have different colours: ${JSON.stringify([a.look, b.look])}`,
				);
	});

	test("the tag's tooltip and accessible name are the repo's full name, and the row's name says it too [FOX-239 AC3]", async () => {
		const { page, idsOf } = await world();
		for (const [repo, short] of SHORT) {
			const id = idsOf(repo)[0];
			const row = ticketRow(page, id);
			const tag = firstIn(rowSub(page, id));
			const named = row.getByLabel(repo, { exact: true });
			assert.equal(
				await named.count(),
				1,
				`${repo}: one element in its row has that accessible name`,
			);
			assert.equal(await textOf(named), short, repo);

			await tag.hover();
			assert.equal(
				await tag.evaluate((e) => {
					const r = e.getBoundingClientRect();
					return document
						.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
						?.closest("[title]")
						?.getAttribute("title");
				}),
				repo,
				`${repo}: the tooltip under the pointer`,
			);
			// The row is a button: a screen reader reads it as one name.
			const inName = new RegExp(`(^|\\s)${repo}(\\s|$)`);
			assert.equal(
				await ticketList(page)
					.getByRole("button", { name: inName })
					.and(row)
					.count(),
				1,
				`${repo}: the row's accessible name has the full name`,
			);
		}
	});

	test("the detail's subtitle starts with the same tag as the list's, and its grey text keeps the repo's full name [FOX-239 AC4]", async () => {
		const { page, idsOf } = await world();
		for (const [repo, short] of SHORT) {
			const id = idsOf(repo)[0];
			await openTicket(page, id);
			const sub = detailSub(page);
			await startsWith(sub, short, "Draft", `detail of ${repo}`);
			const listTag = firstIn(rowSub(page, id));
			assert.equal(await textOf(listTag), short, repo);
			assert.deepEqual(
				(await paintedLook(page, firstIn(sub))).css,
				(await paintedLook(page, listTag)).css,
				`${repo}: the list's colours`,
			);
			const text = await sub.evaluate((e) =>
				[...e.childNodes]
					.filter((n) => n.nodeType === Node.TEXT_NODE)
					.map((n) => n.textContent ?? "")
					.join(""),
			);
			assert.ok(
				text.split(" · ").some((part) => part.trim() === repo),
				`the full name is still in the subtitle's text: ${text}`,
			);
			assert.equal(
				await sub.evaluate((e) => getComputedStyle(e).color),
				await colorOf(page, "--muted"),
				"that text is grey",
			);
		}
	});

	test("a ticket whose repo was deleted from the list keeps its short name, in grey; the others keep a colour [FOX-239 AC5]", async () => {
		const { w, page, idsOf } = await world();
		const gone = "eel-docs-reef";
		const id = idsOf(gone)[0];
		// Deleting a repo cancels its drafts, which the default filter hides.
		await msToggle(ticketList(page).locator("fox-multi-select"), "Cancelled");
		const tag = firstIn(rowSub(page, id));
		assert.equal(await textOf(tag), "EDR", "before the delete");
		const colourful = (l: Look) =>
			Math.max(spread(l.color), spread(l.background)) > GREY;
		assert.ok(colourful(await paintedLook(page, tag)), "a colour while listed");

		assert.equal(
			await page.evaluate(
				async (n) =>
					(
						await fetch(`/admin/api/repos/${n}`, {
							method: "DELETE",
							headers: { "X-Fox": "1", "Content-Type": "application/json" },
						})
					).status,
				gone,
			),
			200,
		);
		assert.equal(await repoListed(w, gone), undefined, "off the hub's list");
		assert.equal(repoTicket(w, id).status, "cancelled");

		const isGrey = (l: Look) =>
			spread(l.color) <= GREY && spread(l.background) <= GREY;
		const check = async (when: string) => {
			await waitFor(
				async () => isGrey(await paintedLook(page, tag)),
				`${when}: the tag of the deleted repo is grey`,
				10_000,
			);
			await startsWith(rowSub(page, id), "EDR", "Cancelled", when);
			assert.ok(
				(await paintedLook(page, tag)).alpha > 0,
				`${when}: a background`,
			);
			for (const [repo, short] of SHORT) {
				if (repo === gone) continue;
				const other = firstIn(rowSub(page, idsOf(repo)[0]));
				assert.equal(await textOf(other), short, when);
				assert.ok(
					colourful(await paintedLook(page, other)),
					`${when}: ${repo}, still listed, has a colour`,
				);
			}
		};
		await check("in the open page");
		await page.reload();
		await ticketRow(page, id).waitFor();
		await check("after a reload");
	});
});
