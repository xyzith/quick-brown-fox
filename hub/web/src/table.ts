import { el, icon, reconcile, setText } from "./dom.ts";

/** What a cell shows: text, or a node of the caller's. */
export type TableCell = string | Node;

/** One column of a `<fox-table>`. */
export type TableCol<R> = {
	key: string;
	label: string;
	/** Text columns sort A→Z first; the others are numbers: right-aligned, biggest first. */
	text?: boolean;
	/** The value it sorts by; undefined always sorts last. */
	value: (r: R) => number | string | undefined;
	/** What the cell shows (default: the value as text, "" for none). */
	cell?: (r: R) => TableCell;
	/** A class on the column's header and data cells (a width, say). */
	className?: string;
};

/** A row fixed on top, out of the sort: `label` spans `span` columns, then one cell per remaining column. */
export type TableSummary = { label: string; span: number; cells: string[] };

/** The sort: a column's key and 1 (ascending) or -1 (descending). */
export type TableSort = { key: string; dir: 1 | -1 };

const collator = new Intl.Collator("en", {
	numeric: true,
	sensitivity: "base",
});

function fill(cell: Element, content: TableCell) {
	if (typeof content === "string") setText(cell, content);
	else if (cell.firstChild !== content || cell.childNodes.length !== 1)
		cell.replaceChildren(content);
}

/**
 * <fox-table> (FOX-103): a sortable table built from column definitions and
 * rows. A header sorts (again = reverse; text A→Z first, numbers biggest
 * first; no value always last; `tieBreak` orders equal values), with
 * `aria-sort` and the sorted column's ↑／↓ icon. Summary rows sit on top
 * in their own tbody, out of the sort. With `expand`, a row's first cell
 * is a button (`aria-expanded`); the row or the button opens its child
 * rows below it, and new data keeps open rows that still exist (`filter` only hides rows; hidden ones stay open). Rows are
 * keyed by `rowKey` and updated in place. Looks: app.css's table block
 * and the --table-* variables.
 */
export class FoxTable<R = unknown> extends HTMLElement {
	#built = false;
	#columns: TableCol<R>[] = [];
	#rows: R[] = [];
	#summary: TableSummary[] = [];
	#sort: TableSort = { key: "", dir: 1 };
	#rowKey: (r: R) => string | number = (r) => String(r);
	#tieBreak: ((a: R, b: R) => number) | undefined;
	#expand: ((r: R) => HTMLTableRowElement[]) | undefined;
	#filter: ((r: R) => boolean) | undefined;
	readonly #open = new Set<string>();
	readonly #head = el("tr");
	readonly #summaryBody = el("tbody.table-summary");
	readonly #body = el("tbody.table-body");
	readonly #trs = new Map<string, HTMLTableRowElement>();

	set columns(v: TableCol<R>[]) {
		this.#columns = v;
		this.#trs.clear();
		this.#buildHead();
		this.#render();
	}
	set rows(v: R[]) {
		this.#rows = v;
		this.#render();
	}
	set summary(v: TableSummary[]) {
		this.#summary = v;
		this.#render();
	}
	set sort(v: TableSort) {
		this.#sort = v;
		this.#render();
	}
	get sort() {
		return this.#sort;
	}
	set rowKey(v: (r: R) => string | number) {
		this.#rowKey = v;
		this.#trs.clear();
		this.#render();
	}
	set tieBreak(v: ((a: R, b: R) => number) | undefined) {
		this.#tieBreak = v;
		this.#render();
	}
	/** Which rows show; a hidden row stays in the data, so it keeps its open state. */
	set filter(v: ((r: R) => boolean) | undefined) {
		this.#filter = v;
		this.#render();
	}
	set expand(v: ((r: R) => HTMLTableRowElement[]) | undefined) {
		this.#expand = v;
		this.#trs.clear();
		this.#render();
	}

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.append(
			el(
				"table.table",
				{},
				el("thead", {}, this.#head),
				this.#summaryBody,
				this.#body,
			),
		);
		this.#render();
	}

	#buildHead() {
		this.#head.replaceChildren(
			...this.#columns.map((c) => {
				const th = el("th", { scope: "col", "data-key": c.key });
				if (c.className) th.classList.add(c.className);
				if (!c.text) th.classList.add("num");
				th.append(
					Object.assign(
						el(
							"button.plain",
							{ type: "button", "aria-description": "Sortable" },
							c.label,
							icon("chevron-up"),
							icon("chevron-down"),
						),
						{ onclick: () => this.#sortBy(c) },
					),
				);
				return th;
			}),
		);
	}

	#sortBy(c: TableCol<R>) {
		this.sort =
			this.#sort.key === c.key
				? { key: c.key, dir: this.#sort.dir > 0 ? -1 : 1 }
				: { key: c.key, dir: c.text ? 1 : -1 };
	}

	/** The rows in the chosen order (no value always last). */
	#sorted(): R[] {
		const col = this.#columns.find((c) => c.key === this.#sort.key);
		const shown = this.#filter ? this.#rows.filter(this.#filter) : this.#rows;
		if (!col) return shown;
		const { dir } = this.#sort;
		const tie = this.#tieBreak ?? (() => 0);
		return shown
			.map((r) => ({ r, v: col.value(r) }))
			.sort((a, b) => {
				if (a.v === undefined || b.v === undefined)
					return a.v === b.v ? tie(a.r, b.r) : a.v === undefined ? 1 : -1;
				const d =
					typeof a.v === "string" || typeof b.v === "string"
						? collator.compare(String(a.v), String(b.v))
						: a.v - b.v;
				return dir * d || tie(a.r, b.r);
			})
			.map((x) => x.r);
	}

	#render() {
		if (!this.#built) return;
		for (const th of this.#head.cells) {
			if (th.dataset.key === this.#sort.key)
				th.setAttribute(
					"aria-sort",
					this.#sort.dir > 0 ? "ascending" : "descending",
				);
			else th.removeAttribute("aria-sort");
		}
		this.#renderSummary();
		const rows = this.#sorted();
		const keys = new Set(rows.map((r) => String(this.#rowKey(r))));
		for (const k of this.#trs.keys()) if (!keys.has(k)) this.#trs.delete(k);
		const all = new Set(this.#rows.map((r) => String(this.#rowKey(r))));
		for (const k of this.#open) if (!all.has(k)) this.#open.delete(k);
		const out: Node[] = [];
		for (const r of rows) {
			const key = String(this.#rowKey(r));
			out.push(this.#row(key, r));
			if (!this.#expand || !this.#open.has(key)) continue;
			for (const child of this.#expand(r)) {
				child.classList.add("table-child");
				out.push(child);
			}
		}
		reconcile(this.#body, out);
	}

	#renderSummary() {
		const trs = [...this.#summaryBody.rows];
		this.#summary.forEach((s, i) => {
			let tr = trs[i];
			if (!tr || tr.cells.length !== 1 + s.cells.length) {
				tr = el(
					"tr",
					{},
					el("th", { scope: "row" }),
					...s.cells.map(() => el("td.num")),
				);
				trs[i] = tr;
			}
			const head = tr.cells[0] as HTMLTableCellElement;
			head.colSpan = s.span;
			setText(head, s.label);
			s.cells.forEach((text, j) => {
				setText(tr.cells[j + 1], text);
			});
		});
		reconcile(this.#summaryBody, trs.slice(0, this.#summary.length));
	}

	#row(key: string, r: R): HTMLTableRowElement {
		let tr = this.#trs.get(key);
		if (!tr) {
			tr = el(
				"tr",
				{ "data-key": key },
				...this.#columns.map((c, i) => {
					const cell = i === 0 ? el("th", { scope: "row" }) : el("td");
					if (c.className) cell.classList.add(c.className);
					if (!c.text) cell.classList.add("num");
					return cell;
				}),
			);
			if (this.#expand) {
				tr.classList.add("expandable");
				tr.cells[0]?.append(el("button.plain", { type: "button" }));
				tr.onclick = () => {
					if (this.#open.has(key)) this.#open.delete(key);
					else this.#open.add(key);
					this.#render();
				};
			}
			this.#trs.set(key, tr);
		}
		this.#columns.forEach((c, i) => {
			const content = c.cell ? c.cell(r) : String(c.value(r) ?? "");
			const cell = tr.cells[i];
			const button =
				i === 0 && this.#expand ? cell.querySelector("button") : null;
			if (button) {
				button.setAttribute("aria-expanded", String(this.#open.has(key)));
				fill(button, content);
			} else fill(cell, content);
		});
		return tr;
	}
}

customElements.define("fox-table", FoxTable);

declare global {
	interface HTMLElementTagNameMap {
		"fox-table": FoxTable;
	}
}
