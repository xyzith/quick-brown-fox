/**
 * FOX-224 helpers: the Runner tab's agent × ability matrix, read by what the
 * owner sees: one <table>, its column headers, each row's header with the
 * agent's name, the runner's name in the row or in a row above it, and the
 * checkboxes in the cells. rowspan and colspan count, no class names do.
 */
import assert from "node:assert/strict";
import type { RunnerId } from "@fox/shared";
import type { Locator, Page } from "playwright";
import { agentApi, agentsListed, agentTab } from "./agents.ts";
import { waitFor } from "./util.ts";

export const ABILITIES = [
	"Tickets",
	"Chat",
	"Art",
	"Draw",
	"Unit tests",
	"E2E tests",
] as const;
export type Ability = (typeof ABILITIES)[number];

/** What a cell shows: ticked, not ticked, or no checkbox at all. */
export type Tick = boolean | null;

interface Cell {
	tick: Tick;
	text: string;
	/** Its <tr> in the table and its place among that row's own cells. */
	row: number;
	col: number;
}
export interface MatrixRow {
	/** "nova/claude". */
	key: string;
	header: Cell;
	cells: Record<Ability, Cell>;
}

/** Every agent's ticks by "runner/agent". */
export type Ticks = Record<string, Record<Ability, Tick>>;

/** The Runner tab's one table. */
export const matrixTable = (page: Page) =>
	page.locator("fox-app main > fox-runners table:visible");

/** Opens the Runner tab with the matrix in view. */
export async function matrixOpen(page: Page) {
	await agentTab(page, "Runners");
	// The cards are there first or with it: the tab itself has loaded.
	await page
		.locator("fox-app main > fox-runners article.runner-card")
		.first()
		.waitFor({ timeout: 10_000 });
	await matrixTable(page)
		.first()
		.waitFor({ timeout: 5000 })
		.catch(() => assert.fail("the Runner tab shows the ability matrix"));
	assert.equal(await matrixTable(page).count(), 1, "one table");
}

/** The table's cells, a merged one repeated in every place it covers. */
const gridOf = (page: Page): Promise<Cell[][]> =>
	matrixTable(page).evaluate((t) => {
		const grid: Cell[][] = [];
		[...(t as HTMLTableElement).rows].forEach((tr, row) => {
			grid[row] ??= [];
			[...tr.cells].forEach((td, col) => {
				const box = td.querySelector<HTMLInputElement>("input[type=checkbox]");
				const cell = {
					tick: box ? box.checked : null,
					text: (td.textContent ?? "").replace(/\s+/g, " ").trim(),
					row,
					col,
				};
				let x = 0;
				while (grid[row][x]) x++;
				for (let dy = 0; dy < td.rowSpan; dy++)
					for (let dx = 0; dx < td.colSpan; dx++) {
						grid[row + dy] ??= [];
						grid[row + dy][x + dx] = cell;
					}
			});
		});
		return grid;
	});

/**
 * The matrix's agent rows, top to bottom. `agents` are the ones to expect,
 * as "runner/agent"; a runner is told by its name (NOVA, Rho).
 */
export async function matrixRows(
	page: Page,
	agents: string[],
): Promise<MatrixRow[]> {
	const grid = await gridOf(page);
	const column = Object.fromEntries(
		ABILITIES.map((a) => {
			const xs = new Set(
				grid.flatMap((r) => r.flatMap((c, x) => (c.text === a ? [x] : []))),
			);
			assert.equal(xs.size, 1, `one column headed "${a}"`);
			return [a, [...xs][0]];
		}),
	) as Record<Ability, number>;
	const ids = [...new Set(agents.map((a) => a.split("/")[1]))];
	const first = Math.min(...Object.values(column));
	const rows: MatrixRow[] = [];
	let runner: string | undefined;
	for (const r of grid) {
		// A runner's name stands left of the abilities, or in a row of its own.
		const name = r
			.map((c) => /\b(NOVA|Rho)\b/.exec(c.text)?.[1])
			.find((n) => n !== undefined);
		if (name) runner = name === "NOVA" ? "nova" : "rho";
		const head = r
			.slice(0, first)
			.map((c) => ({ c, id: ids.find((id) => c.text.includes(id)) }))
			.find((h) => h?.id);
		if (!head) continue;
		assert.ok(runner, `the runner of "${head.c.text}" is named`);
		rows.push({
			key: `${runner}/${head.id}`,
			header: head.c,
			cells: Object.fromEntries(
				ABILITIES.map((a) => [a, r[column[a]]]),
			) as Record<Ability, Cell>,
		});
	}
	return rows;
}

const cellAt = (page: Page, c: Cell): Locator =>
	matrixTable(page)
		.locator("tr")
		.nth(c.row)
		.locator(":scope > th, :scope > td")
		.nth(c.col);

async function rowOf(page: Page, agent: string) {
	const row = (await matrixRows(page, [agent])).find((r) => r.key === agent);
	assert.ok(row, `the matrix has a row for ${agent}`);
	return row;
}

/** The checkbox of `agent` ("runner/agent") for an ability. */
export const matrixBox = async (page: Page, agent: string, a: Ability) =>
	cellAt(page, (await rowOf(page, agent)).cells[a]).getByRole("checkbox");

/** The header cell of `agent`'s row. */
export const matrixAgent = async (page: Page, agent: string) =>
	cellAt(page, (await rowOf(page, agent)).header);

/** The header cell of an ability's column. */
export async function matrixColumn(page: Page, a: Ability) {
	const cell = (await gridOf(page)).flat().find((c) => c.text === a);
	assert.ok(cell, `a column headed "${a}"`);
	return cellAt(page, cell);
}

/** What the hub has stored, as the matrix should show it. */
export async function hubTicks(http: string): Promise<Ticks> {
	const listed = (await agentsListed(http)) ?? {};
	const { caps } = (
		await agentApi<{ caps: Record<string, Record<string, boolean>> }>(
			http,
			"GET",
			"/runners",
		)
	).json;
	return Object.fromEntries(
		Object.entries(listed).flatMap(([runner, agents]) =>
			agents.map((a) => [
				`${runner}/${a.id}`,
				{
					Tickets: a.caps.tickets,
					Chat: a.caps.chat,
					Art: a.caps.art ?? false,
					Draw: a.kind === "grok" ? (a.caps.draw ?? false) : null,
					"Unit tests": caps[runner]["test-unit"],
					"E2E tests": caps[runner]["test-e2e"],
				},
			]),
		),
	);
}

/** What the matrix shows now. */
export async function shownTicks(page: Page, agents: string[]): Promise<Ticks> {
	return Object.fromEntries(
		(await matrixRows(page, agents)).map((r) => [
			r.key,
			Object.fromEntries(ABILITIES.map((a) => [a, r.cells[a].tick])) as Record<
				Ability,
				Tick
			>,
		]),
	);
}

/** The hub stores `want`, and the matrix comes to show the same. */
export async function ticksAre(
	page: Page,
	http: string,
	want: Ticks,
	what: string,
) {
	const settles = async (read: () => Promise<Ticks>, who: string) => {
		let last: Ticks = {};
		const key = (t: Ticks) =>
			JSON.stringify(
				Object.keys(t)
					.sort()
					.map((k) => [k, ABILITIES.map((a) => t[k][a])]),
			);
		await waitFor(
			async () => {
				last = await read();
				return key(last) === key(want);
			},
			`${who}: ${what}`,
			5000,
		).catch(() => assert.deepEqual(last, want, `${who}: ${what}`));
	};
	await settles(() => hubTicks(http), "the hub");
	await settles(() => shownTicks(page, Object.keys(want)), "the matrix");
}

/** `t` with some of one agent's ticks changed. */
export const withTicks = (
	t: Ticks,
	agent: string,
	change: Partial<Record<Ability, Tick>>,
): Ticks => ({ ...t, [agent]: { ...t[agent], ...change } });

/** The owner sets a runner's own test abilities. */
export async function setTestCaps(
	http: string,
	runner: RunnerId,
	caps: { "test-unit"?: boolean; "test-e2e"?: boolean },
) {
	const r = await agentApi(http, "PUT", `/runners/${runner}/caps`, { caps });
	assert.equal(r.status, 200, `PUT caps of ${runner}: ${r.json.error}`);
}
