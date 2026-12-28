/**
 * FOX-98's Usage tab (<fox-usage>, #/usage) as its e2e tests read it, and
 * the small helpers its protocol tests share: token tuples, retried
 * assertions, the hub's /admin/api/usage.
 */
import type { PlannerUsage, Tokens } from "@fox/shared";
import type { Page } from "playwright";
import { ownerHeaders } from "./access.ts";
import { sleep } from "./util.ts";

/** Tokens from a tuple: input, cacheWrite, cacheRead, output. */
export const tk = (
	input: number,
	cacheWrite: number,
	cacheRead: number,
	output: number,
): Tokens => ({ input, cacheWrite, cacheRead, output });

/** `a` and `b` within a millionth (sums of floats). */
export const nearUsd = (a: number | undefined, b: number) =>
	a !== undefined && Math.abs(a - b) < 1e-6;

/**
 * Runs `f` (assertions) until it passes; after `ms` the last failure is
 * thrown, so the message says what was seen.
 */
export async function eventually<T>(
	f: () => T | Promise<T>,
	ms = 15_000,
): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		try {
			return await f();
		} catch (e) {
			if (Date.now() > end) throw e;
			await sleep(50);
		}
	}
}

/** The hub's planner usage rows (GET /admin/api/usage, as the owner). */
export async function plannerUsageOf(http: string): Promise<PlannerUsage[]> {
	const r = await fetch(`${http}/admin/api/usage`, {
		headers: { ...(await ownerHeaders()), "X-Fox": "1" },
	});
	if (!r.ok) throw new Error(`GET /admin/api/usage: ${r.status}`);
	return ((await r.json()) as { planners: PlannerUsage[] }).planners;
}

/** The Usage tab's element. */
export const usageView = (page: Page) => page.locator("fox-usage");

/** What the Usage table shows: its column headers and visible rows (cells by column, colspans expanded). */
export interface UsageTable {
	headers: string[];
	rows: string[][];
}

/**
 * Reads the Usage table: the header row is the one with a cell 「Hit rate」;
 * every other visible row (summary, ticket and session rows, in page
 * order) is a list of cell texts, one per column (a cell spanning n
 * columns fills n places). Sort marks in header texts are dropped.
 */
export async function readUsage(page: Page): Promise<UsageTable> {
	return (await page.evaluate(READ_USAGE)) as UsageTable;
}

// A string: tsx would wrap the inner arrows in its __name helper.
const READ_USAGE = `(() => {
	const root = document.querySelector("fox-usage");
	if (!root) return { headers: [], rows: [] };
	const cells = (tr) =>
		[...tr.querySelectorAll(":scope > th, :scope > td")].flatMap((c) =>
			Array(c.colSpan || 1).fill((c.textContent ?? "").replace(/\\s+/g, " ").trim()),
		);
	const norm = (c) => c.replace(/[^\\w %()]/g, "").trim();
	const trs = [...root.querySelectorAll("tr")].filter((tr) => tr.checkVisibility());
	const head = trs.find((tr) => cells(tr).some((c) => norm(c) === "Hit rate"));
	return {
		headers: head ? cells(head).map(norm) : [],
		rows: trs.filter((tr) => tr !== head).map(cells),
	};
})()`;

/** A column of the table by its header; throws if missing. */
export function col(t: UsageTable, name: string): number {
	const i = t.headers.indexOf(name);
	if (i < 0)
		throw new Error(
			`no column ${name} in the Usage table (${JSON.stringify(t.headers)})`,
		);
	return i;
}

/** The row with a cell reading exactly `text` (a summary label, `FOX-12`); throws if none. */
export function usageRow(t: UsageTable, text: string): string[] {
	const r = t.rows.find((row) => row.includes(text));
	if (!r)
		throw new Error(
			`no row ${text} in the Usage table (${JSON.stringify(t.rows)})`,
		);
	return r;
}

/** The cell of `row` under header `name`. */
export const cellOf = (t: UsageTable, row: string[], name: string) =>
	row[col(t, name)];

/** The ticket ids of the ticket rows (a cell `FOX-<n>`), in order. */
export const usageIds = (t: UsageTable) =>
	t.rows.flatMap((row) => {
		const c = row.find((x) => /^FOX-\d+$/.test(x));
		return c ? [Number(c.slice(4))] : [];
	});

/** Session rows: rows with a cell reading ticket, manager or worker. */
export const sessionRows = (t: UsageTable) =>
	t.rows.filter((row) =>
		row.some((c) => c === "ticket" || c === "manager" || c === "worker"),
	);

/** A token cell as a number (non-digits stripped); "—" stays "—". */
export const tokenCell = (s: string | undefined) =>
	s === "—" ? "—" : Number((s ?? "").replace(/\D/g, ""));

/** The four token cells and cost and ratios of `row`, by header. */
export function usageCells(t: UsageTable, row: string[]) {
	return {
		cost: cellOf(t, row, "Cost"),
		input: tokenCell(cellOf(t, row, "Input")),
		cacheWrite: tokenCell(cellOf(t, row, "Cache write")),
		cacheRead: tokenCell(cellOf(t, row, "Cache read")),
		output: tokenCell(cellOf(t, row, "Output")),
		hit: cellOf(t, row, "Hit rate"),
		write: cellOf(t, row, "Write ratio"),
	};
}

/** Expected cells for usageCells: cost text, tokens, ratio texts. */
export const expectCells = (
	cost: string,
	t: Tokens | undefined,
	hit: string,
	write: string,
) => ({
	cost,
	input: t ? t.input : "—",
	cacheWrite: t ? t.cacheWrite : "—",
	cacheRead: t ? t.cacheRead : "—",
	output: t ? t.output : "—",
	hit,
	write,
});

/** A full load of the page at #/usage (a fresh tab state); resolves once its table shows. */
export async function loadUsage(page: Page) {
	await page.goto("/admin#/usage");
	await page.reload();
	await usageView(page).waitFor({ state: "visible" });
	await usageView(page)
		.getByRole("columnheader", { name: /^Hit rate/ })
		.waitFor();
}

/** Picks a time range (Last 7 days, Last 30 days, All): a select's option or a control labelled so. */
export async function pickRange(page: Page, label: string) {
	const sel = usageView(page).locator("select");
	if ((await sel.count()) > 0) {
		await sel.first().selectOption({ label });
		return;
	}
	await usageView(page).getByText(label, { exact: true }).first().click();
}

/** Clicks the column header `name` (a sort). */
export async function sortBy(page: Page, name: string) {
	await usageView(page)
		.getByRole("columnheader", { name: new RegExp(`^${name}`) })
		.click();
}

/** Clicks the row with a cell reading exactly `text`. */
export async function clickUsageRow(page: Page, text: string) {
	await usageView(page)
		.locator("tr")
		.filter({
			has: page.locator("th, td").getByText(text, { exact: true }),
		})
		.first()
		.click();
}
