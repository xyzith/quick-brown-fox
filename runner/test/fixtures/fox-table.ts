/**
 * FOX-103's shared sortable table <fox-table> as its e2e tests read it:
 * header cells (key, label, aria-sort, which sort icons show), summary
 * rows, body rows (key, child row or not, aria-expanded, text) and the
 * computed looks (borders, backgrounds) compared against :root's
 * variables. The page side is strings: tsx would wrap inner arrows in
 * its __name helper.
 */
import type { Page } from "playwright";

/** The Usage tab's <fox-table>. */
export const USAGE_TABLE = "fox-usage fox-table";

/** What a <fox-table> shows. */
export interface FoxTableView {
	heads: {
		key: string;
		label: string;
		sort: string | null;
		/** Visible sort icons, in order (true = shown). */
		icons: boolean[];
	}[];
	/** Whether the first tbody after the thead is tbody.table-summary. */
	summaryFirst: boolean;
	/** Visible summary rows' cell texts. */
	summary: string[][];
	/** Visible rows of tbody.table-body, in order. */
	rows: {
		key: string | null;
		child: boolean;
		expanded: string | null;
		text: string;
	}[];
}

/** Waits (up to `ms`) for the <fox-table> at `sel` to be in the page; throws saying it is missing. */
export async function foxTableIn(page: Page, sel: string, ms = 5000) {
	try {
		await page.locator(sel).first().waitFor({ state: "attached", timeout: ms });
	} catch {
		throw new Error(`no <fox-table> at ${sel} (FOX-103)`);
	}
	return page.locator(sel).first();
}

/** Reads the first <fox-table> matching `sel`. */
export async function readFoxTable(
	page: Page,
	sel: string,
): Promise<FoxTableView> {
	return (await page.evaluate(`(() => {
		const root = document.querySelector(${JSON.stringify(sel)});
		if (!root) throw new Error("no <fox-table> at " + ${JSON.stringify(sel)});
		const table = root.querySelector("table");
		if (!table) throw new Error("<fox-table> renders no <table>");
		const text = (n) => (n.textContent ?? "").replace(/\\s+/g, " ").trim();
		const heads = [...table.querySelectorAll("thead th")].map((th) => ({
			key: th.dataset.key ?? "",
			label: text(th),
			sort: th.getAttribute("aria-sort"),
			icons: [...th.querySelectorAll("svg.icon")].map((s) => s.checkVisibility()),
		}));
		const bodies = [...table.tBodies];
		const visible = (tb) =>
			tb ? [...tb.rows].filter((tr) => tr.checkVisibility()) : [];
		return {
			heads,
			summaryFirst: bodies[0]?.classList.contains("table-summary") ?? false,
			summary: visible(table.querySelector("tbody.table-summary")).map((tr) =>
				[...tr.cells].map(text),
			),
			rows: visible(table.querySelector("tbody.table-body")).map((tr) => ({
				key: tr.dataset.key ?? null,
				child: tr.classList.contains("table-child"),
				expanded:
					tr.querySelector(":scope > th[scope=row] button")?.getAttribute("aria-expanded") ?? null,
				text: text(tr),
			})),
		};
	})()`)) as FoxTableView;
}

/** The data rows' keys (child rows left out), in order. */
export const dataKeys = (v: FoxTableView) =>
	v.rows.filter((r) => !r.child).map((r) => r.key);

/** :root's declared value of a custom property ("" when not declared). */
export const rootVar = (page: Page, name: string) =>
	page.evaluate(
		`getComputedStyle(document.documentElement).getPropertyValue(${JSON.stringify(name)}).trim()`,
	) as Promise<string>;

/** Computed style props of every element matching `sel` (all in the page). */
export async function stylesOf(
	page: Page,
	sel: string,
	props: string[],
): Promise<Record<string, string>[]> {
	return (await page.evaluate(`(() => {
		const props = ${JSON.stringify(props)};
		return [...document.querySelectorAll(${JSON.stringify(sel)})]
			.filter((e) => e.checkVisibility())
			.map((e) => {
				const s = getComputedStyle(e);
				return Object.fromEntries(props.map((p) => [p, s[p]]));
			});
	})()`)) as Record<string, string>[];
}

/**
 * The background each visible row of `sel`'s tbody.table-body shows: its
 * first cell's when that is not transparent, else the row's. Moves the
 * mouse away first (a hovered row shows the hover colour).
 */
export async function bodyRowBackgrounds(
	page: Page,
	sel: string,
): Promise<string[]> {
	await page.mouse.move(1, 1);
	return (await page.evaluate(`(() => {
		const root = document.querySelector(${JSON.stringify(sel)});
		const tb = root?.querySelector("table tbody.table-body");
		if (!tb) return [];
		const clear = (c) => c === "transparent" || c === "rgba(0, 0, 0, 0)";
		return [...tb.rows]
			.filter((tr) => tr.checkVisibility())
			.map((tr) => {
				const cell = tr.cells[0];
				const c = cell ? getComputedStyle(cell).backgroundColor : "";
				return cell && !clear(c) ? c : getComputedStyle(tr).backgroundColor;
			});
	})()`)) as string[];
}
