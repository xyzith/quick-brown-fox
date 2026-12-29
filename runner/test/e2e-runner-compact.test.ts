/**
 * FOX-303 end to end: the Runner tab's cards and Details dialog, compact: two
 * rows for the runner and two per agent, the settings side by side under one
 * Save, buttons of one size, an icon for Delete. The real page in Chromium
 * on a real hub with a real NOVA runner (fake claude, logged in, with usage).
 * World: fixtures/agent-gates.ts, one per test.
 */

import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import type { Locator, Page } from "playwright";
import { controlSocket } from "../src/paths.ts";
import { gateAccount, gateChat, gateRunner } from "./fixtures/agent-gates.ts";
import {
	agentCard,
	agentDetails,
	agentPage,
	agentSection,
	agentViews,
} from "./fixtures/agents.ts";
import {
	type AdminPage,
	closeBrowser,
	runnerDetails,
} from "./fixtures/browser.ts";
import {
	finishSetup,
	finishTeardown,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

const DESKTOP = { width: 1400, height: 900 };
const PHONE = { width: 390, height: 800 };
const AGENT = "claude";

let opened: AdminPage | undefined;

/** A page paired with NOVA, whose agents are logged in; the first has used 50% / 20%. */
async function novaPage(size = DESKTOP, accounts = [gateAccount("1")]) {
	const w = await finishWorld({ order: ["nova", "rho"] });
	const { d } = await gateRunner(w, "nova", accounts);
	await gateChat(d, "nova", AGENT, "RATE 0.5 0.2 7200 172800");
	await waitFor(() => {
		const a = agentViews(d, "nova")?.find((v) => v.id === AGENT) as
			| { quota?: { windows?: Record<string, unknown> } }
			| undefined;
		return a?.quota?.windows?.five_hour;
	}, "the hub has the agent's usage");
	opened = await agentPage(w.http, controlSocket(w.paths.nova), "nova");
	const { page } = opened;
	page.setDefaultTimeout(5000);
	await page.setViewportSize(size);
	return page;
}

/** NOVA's card, once it shows the usage and the CLI's version. */
async function novaCard(page: Page) {
	const card = await agentCard(page, "nova");
	await seen(agentSection(card, AGENT).getByText(/^5h/), "the agent's usage");
	await seen(card.getByText(/Claude CLI/), "the Claude CLI version");
	return card;
}
/** NOVA's Details, open. */
const novaDetails = async (page: Page) =>
	runnerDetails(await agentCard(page, "nova"));

/** `l` is on the page, or the test fails saying `what` is missing. */
async function seen(l: Locator, what: string) {
	await l
		.first()
		.waitFor({ timeout: 5000 })
		.catch(() => assert.fail(`not shown: ${what}`));
	return l.first();
}
const named = (scope: Locator, name: string) =>
	scope
		.getByRole("button", { name, exact: true })
		.and(scope.page().locator(":visible"));

// ---- geometry ----

interface Item {
	what: string;
	top: number;
	bottom: number;
	left: number;
	right: number;
}
/** On one row: each one's middle is within the other's height. */
const sameRow = (a: Item, b: Item) => {
	const ma = (a.top + a.bottom) / 2;
	const mb = (b.top + b.bottom) / 2;
	return ma > b.top && ma < b.bottom && mb > a.top && mb < a.bottom;
};

async function itemOf(l: Locator, what: string): Promise<Item> {
	const b = await (await seen(l, what)).boundingBox();
	assert.ok(b, `${what} has a box`);
	return {
		what,
		top: b.y,
		bottom: b.y + b.height,
		left: b.x,
		right: b.x + b.width,
	};
}

/** Every named thing is on the first one's row. */
async function onOneRow(all: [string, Locator][]) {
	const [first, ...rest] = await Promise.all(
		all.map(([what, l]) => itemOf(l, what)),
	);
	for (const i of rest)
		assert.ok(
			sameRow(first, i),
			`"${i.what}" (${i.top}-${i.bottom}) is on the row of "${first.what}" (${first.top}-${first.bottom})`,
		);
}

/** The visible controls and lines of text in `scope`, but not in `skip`. */
const itemsIn = (scope: Locator, skip: string): Promise<Item[]> =>
	scope.evaluate((root, skip) => {
		const out: Item[] = [];
		const walk = document.createTreeWalker(
			root,
			NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
		);
		for (let n = walk.nextNode(); n; n = walk.nextNode()) {
			const e = n instanceof Element ? n : n.parentElement;
			if (!e?.checkVisibility({ visibilityProperty: true })) continue;
			if (skip && e.closest(skip)) continue;
			let rects: Iterable<DOMRect>;
			if (n instanceof Element) {
				if (!n.matches("button, input, select, svg")) continue;
				if (n.matches("button *")) continue;
				rects = [n.getBoundingClientRect()];
			} else {
				if (!n.textContent?.trim() || e.closest("button, select")) continue;
				const range = document.createRange();
				range.selectNodeContents(n);
				rects = range.getClientRects();
			}
			for (const r of rects)
				if (r.width > 1 && r.height > 1)
					out.push({
						what: (n.textContent || e.getAttribute("name") || e.tagName)
							.replace(/\s+/g, " ")
							.trim(),
						top: r.top,
						bottom: r.bottom,
						left: r.left,
						right: r.right,
					});
		}
		return out;
	}, skip);

/** The rows `items` fall into, top to bottom, as their texts. */
function rowsOf(items: Item[]): string[] {
	const rows: Item[][] = [];
	for (const i of items.toSorted(
		(a, b) => a.top + a.bottom - b.top - b.bottom,
	)) {
		const row = rows.find((r) => r.some((x) => sameRow(x, i)));
		if (row) row.push(i);
		else rows.push([i]);
	}
	return rows.map((r) =>
		r
			.toSorted((a, b) => a.left - b.left)
			.map((i) => i.what)
			.join(" | "),
	);
}
const twoRows = (rows: string[], whose: string) =>
	assert.equal(
		rows.length,
		2,
		`${whose} takes two rows, not:\n${rows.join("\n")}`,
	);

// ---- Details ----

const limitBox = (d: Locator) => d.getByLabel(/^Max concurrent tickets/);
const testJobsBox = (d: Locator) => d.getByLabel(/^Max concurrent test jobs/);
const daysBox = (d: Locator) => d.getByLabel(/archived sessions/i);
const fiveBox = (d: Locator) => d.getByLabel(/5-hour usage/);
const sevenBox = (d: Locator) => d.getByLabel(/7-day usage/);
const totalBox = (d: Locator) => d.getByLabel(/^5-hour total/);
const repoBox = (d: Locator) =>
	d.getByRole("checkbox", { name: "fox", exact: true });

/** The one Save for the settings; fails while Details shows any other. */
async function theSave(d: Locator) {
	const saves = d
		.getByRole("button", { name: /^Save/ })
		.and(d.page().locator(":visible"));
	await seen(saves, "a Save button in Details");
	assert.deepEqual(
		(await saves.allTextContents()).map((t) => t.trim()),
		["Save"],
		"Details shows one Save button",
	);
	return saves;
}

/** `box` holds `want` (within 5s: the hub's and the runner's values arrive). */
async function holds(box: Locator, want: string, what: string) {
	await seen(box, what);
	await waitFor(
		async () => (await box.inputValue()) === want,
		`${what} is ${want}`,
		5000,
	).catch(async () => assert.equal(await box.inputValue(), want, what));
}

/** Save has nothing (more) to save. */
const settled = (save: Locator, when: string) =>
	waitFor(
		async () =>
			(await save.isDisabled()) &&
			(await save.getAttribute("aria-busy")) !== "true",
		`Save is off ${when}`,
		8000,
	);

before(() => finishSetup("fox-e2e-runner-compact-", { web: true }));
afterEach(async () => {
	await opened?.context.close().catch(() => {});
	opened = undefined;
	await finishTeardown();
});
after(() => closeBrowser());

describe("compact runner cards and Details (FOX-303)", () => {
	test("1400px: the runner's own part of its card is two rows: name, online, CLI version and Details; auto-start state and its two buttons [FOX-303 AC1]", async () => {
		const card = await novaCard(await novaPage());
		await onOneRow([
			["NOVA", card.getByText("NOVA", { exact: true })],
			["online", card.getByText("online", { exact: true })],
			["Claude CLI version", card.getByText(/Claude CLI/)],
			["Details", named(card, "Details")],
		]);
		await onOneRow([
			["Auto-start state", card.getByText(/^Auto-start (on|paused)$/)],
			["Pause auto-start", named(card, "Pause auto-start")],
			["Prepare to shut down", named(card, "Prepare to shut down")],
		]);
		// The agents and the row that adds one are not the runner's own.
		const add = await itemOf(named(card, "Add agent"), "Add agent");
		const own = await itemsIn(card, "dialog, section.runner-agent, select");
		twoRows(rowsOf(own.filter((i) => !sameRow(i, add))), "the runner");
	});

	test("1400px: an agent on the card is two rows: name and usage; login state and Log in again; Kind and Add agent share a row, Kind only as wide as its content [FOX-303 AC2]", async () => {
		const card = await novaCard(await novaPage());
		const agent = agentSection(card, AGENT);
		await onOneRow([
			["agent name", agent.getByText(`claude · ${AGENT}`, { exact: true })],
			["usage", agent.getByText(/^5h/)],
		]);
		await onOneRow([
			["login state", agent.getByText(/^Logged in/)],
			["Log in again", named(agent, "Log in again")],
		]);
		twoRows(rowsOf(await itemsIn(agent, "dialog")), "the agent");
		const kind = card.getByLabel("Kind", { exact: true });
		await onOneRow([
			["Kind", kind],
			["Add agent", named(card, "Add agent")],
		]);
		const k = await itemOf(kind, "Kind");
		assert.ok(
			k.right - k.left < 200,
			`Kind is as wide as its content (${k.right - k.left}px)`,
		);
	});

	test("1400px, Details: the three number settings share a row, the agent's two thresholds and 5-hour total another, boxes level; the total's estimate is right below [FOX-303 AC3]", async () => {
		const d = await novaDetails(await novaPage());
		const level = async (all: [string, Locator][]) => {
			const [first, ...rest] = await Promise.all(
				all.map(([what, l]) => itemOf(l, what)),
			);
			for (const i of rest)
				for (const edge of ["top", "bottom"] as const)
					assert.ok(
						Math.abs(i[edge] - first[edge]) <= 1,
						`"${i.what}" is level with "${first.what}": ${edge} ${i[edge]} and ${first[edge]}`,
					);
			return first;
		};
		await level([
			["Max concurrent tickets", limitBox(d)],
			["Max concurrent test jobs", testJobsBox(d)],
			["archived sessions days", daysBox(d)],
		]);
		const agents = await level([
			["5-hour threshold", fiveBox(d)],
			["7-day threshold", sevenBox(d)],
			["5-hour total", totalBox(d)],
		]);
		const note = await itemOf(d.getByText(/^5-hour total: /), "the estimate");
		const gap = note.top - agents.bottom;
		assert.ok(gap >= -1 && gap <= 24, `the estimate is right below (${gap}px)`);
	});

	test("Details has one Save, off with nothing changed: one press saves ticket limit, archive days, 7-day threshold and 5-hour total, it is off again, and a reload shows all four [FOX-303 AC4]", async () => {
		const page = await novaPage();
		let d = await novaDetails(page);
		const save = await theSave(d);
		await holds(daysBox(d), "30", "archive days before");
		await holds(sevenBox(d), "90", "7-day threshold before");
		await settled(save, "before any change");
		const want: [string, (d: Locator) => Locator, string][] = [
			["ticket limit", limitBox, "3"],
			["archive days", daysBox, "12"],
			["7-day threshold", sevenBox, "85"],
			["5-hour total", totalBox, "40"],
		];
		for (const [what, box, v] of want) {
			assert.notEqual(await box(d).inputValue(), v, `${what} is new`);
			await box(d).fill(v);
		}
		assert.ok(await save.isEnabled(), "Save is on after the changes");
		await save.click();
		await settled(save, "after the save");
		await theSave(d);
		await page.reload();
		d = await novaDetails(page);
		for (const [what, box, v] of want)
			await holds(box(d), v, `${what} after a reload`);
		await settled(await theSave(d), "after a reload");
	});

	test("a repo unticked without Save is still ticked after a reload; unticked and saved it stays off [FOX-303 AC5]", async () => {
		const page = await novaPage();
		let d = await novaDetails(page);
		await seen(repoBox(d), "the repo's checkbox");
		assert.ok(await repoBox(d).isChecked(), "ticked at first");
		await repoBox(d).uncheck();
		// Time for a save that should not happen.
		await sleep(500);
		await page.reload();
		d = await novaDetails(page);
		await seen(repoBox(d), "the repo's checkbox");
		assert.ok(await repoBox(d).isChecked(), "not saved without Save");
		await repoBox(d).uncheck();
		const save = await theSave(d);
		await save.click();
		await settled(save, "after the save");
		await page.reload();
		d = await novaDetails(page);
		await seen(repoBox(d), "the repo's checkbox");
		assert.equal(await repoBox(d).isChecked(), false, "saved with Save");
	});

	for (const [bad, limit, seven] of [
		["threshold", "3", "101"],
		["ticket limit", "0", "85"],
	])
		test(`the hub refuses the ${bad}: the other change is not saved either, the reason shows and the boxes keep what was typed [FOX-303 AC6]`, async () => {
			const page = await novaPage();
			let d = await novaDetails(page);
			const save = await theSave(d);
			await holds(sevenBox(d), "90", "7-day threshold before");
			const was = await limitBox(d).inputValue();
			assert.notEqual(was, limit);
			await limitBox(d).fill(limit);
			await sevenBox(d).fill(seven);
			// Past the page's own check, so that the hub is the one to refuse.
			for (const box of [limitBox(d), sevenBox(d)])
				await box.evaluate((e) => {
					for (const a of ["min", "max", "step"]) e.removeAttribute(a);
				});
			const alerts = page
				.locator('[role="alert"]:visible')
				.filter({ hasText: /\S/ });
			assert.equal(await alerts.count(), 0, "no error before");
			const refused = page
				.waitForResponse(
					(r) => r.url().includes("/admin/api/") && r.status() >= 400,
				)
				.catch(() => undefined);
			await save.click();
			assert.ok(await refused, "the hub refused the save");
			await seen(alerts, "the reason");
			await holds(limitBox(d), limit, "the ticket limit typed");
			await holds(sevenBox(d), seven, "the threshold typed");
			await page.reload();
			d = await novaDetails(page);
			await holds(sevenBox(d), "90", "7-day threshold after a reload");
			await holds(limitBox(d), was, "ticket limit after a reload");
		});

	test("the text buttons of the card and of Details are all as high as Details [FOX-303 AC7]", async () => {
		const card = await novaCard(await novaPage());
		const heights: Record<string, number> = {};
		const measure = async (scope: Locator, names: string[]) => {
			for (const name of names) {
				const i = await itemOf(named(scope, name), name);
				heights[name] = i.bottom - i.top;
			}
		};
		await measure(card, [
			"Details",
			"Pause auto-start",
			"Prepare to shut down",
			"Log in again",
			"Add agent",
		]);
		const d = await runnerDetails(card);
		await measure(d, ["Rename", "Save", "Revoke"]);
		const all = Object.values(heights);
		assert.ok(
			Math.max(...all) - Math.min(...all) <= 1,
			`one height: ${JSON.stringify(heights)}`,
		);
	});

	test("an agent's Delete is an icon button: it asks first, Cancel keeps the agent, Confirm delete removes it [FOX-303 AC8]", async () => {
		const page = await novaPage(DESKTOP, [gateAccount("1"), gateAccount("2")]);
		const card = await novaCard(page);
		const ids = await card
			.locator("section.runner-agent")
			.evaluateAll((all) => all.map((e) => (e as HTMLElement).dataset.agent));
		const added = ids.find((id) => id !== AGENT);
		assert.ok(added, "NOVA has a second agent");
		const s = await agentDetails(page, "nova", added);
		const del = await seen(named(s, "Delete"), "the agent's Delete");
		assert.equal((await del.textContent())?.trim(), "", "an icon, no text");
		assert.equal(await del.locator("svg").count(), 1, "its icon");
		assert.equal(await named(s, "Confirm delete").count(), 0);
		await del.click();
		await seen(named(s, "Confirm delete"), "Confirm delete");
		await named(s, "Cancel").click();
		await seen(named(s, "Delete"), "Delete again after Cancel");
		await sleep(300);
		assert.ok(await s.isVisible(), "Cancel keeps the agent");
		await named(s, "Delete").click();
		await named(s, "Confirm delete").click();
		await s.waitFor({ state: "detached" });
		await agentSection(card, added).waitFor({ state: "detached" });
		assert.equal(await agentSection(card, AGENT).count(), 1, "the other stays");
	});

	test("390px: neither the Runner tab nor Details scrolls sideways, every control is inside [FOX-303 AC9]", async () => {
		const page = await novaPage(PHONE);
		const card = await novaCard(page);
		const fits = async (l: Locator, what: string) => {
			const w = await l.evaluate((e) => [e.scrollWidth, e.clientWidth]);
			assert.ok(w[0] <= w[1], `${what} scrolls sideways: ${w.join(" > ")}`);
		};
		const inside = async (scope: Locator, skip: string) => {
			const box = await itemOf(scope, "the box");
			for (const i of await itemsIn(scope, skip))
				assert.ok(
					i.left >= box.left && i.right <= box.right,
					`"${i.what}" (${i.left}-${i.right}) is inside ${box.left}-${box.right}`,
				);
		};
		await fits(page.locator("html"), "the Runner tab");
		await inside(card, "dialog");
		const d = await runnerDetails(card);
		await seen(sevenBox(d), "the agent's settings");
		await fits(d, "Details");
		await fits(page.locator("html"), "the page under Details");
		await inside(d, "");
	});
});
