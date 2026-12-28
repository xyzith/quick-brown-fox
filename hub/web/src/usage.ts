import {
	addTokens,
	type ContextStats,
	countText,
	hitRate,
	type PlannerUsage,
	pctText,
	type SessionUsage,
	sumContextStats,
	type Ticket,
	type Tokens,
	ticketRef,
	ticketSessions,
	ticketTokens,
	writeRatio,
	zeroTokens,
} from "../../../shared/src/index.ts";
import { type Api, api } from "./api.ts";
import { el } from "./dom.ts";
import type { FoxTable, TableCol } from "./table.ts";
import "./table.ts";
import { STATUS } from "./ticket-util.ts";
import { ToastFeed } from "./toast-feed.ts";

const DAY = 86_400_000;
/** The time filter's choices; the first is shown on every load (not remembered). */
const RANGES = [
	{ value: "30", label: "Last 30 days", days: 30 },
	{ value: "7", label: "Last 7 days", days: 7 },
	{ value: "all", label: "All", days: Number.POSITIVE_INFINITY },
] as const;

/**
 * What one table row adds up to: cost, tokens, turns and peak context
 * (FOX-114), any of them may be unknown.
 */
type Sums = { usd?: number; tokens?: Tokens } & ContextStats;

/**
 * Sums of several rows: a part without cost or tokens adds nothing to that
 * column; turns add up, the peak is the largest (`sumContextStats`).
 */
function sum(parts: Sums[]): Sums {
	const out: Sums = sumContextStats(parts);
	for (const p of parts) {
		if (p.usd !== undefined) out.usd = (out.usd ?? 0) + p.usd;
		if (p.tokens) out.tokens = addTokens(out.tokens ?? zeroTokens(), p.tokens);
	}
	return out;
}

const usdText = (v: number | undefined) =>
	v === undefined ? "—" : `$${v.toFixed(2)}`;

/** The nine figure cells of a row: cost, the four tokens, the two ratios, turns, peak context. */
const figures = (s: Sums) => [
	usdText(s.usd),
	countText(s.tokens?.input),
	countText(s.tokens?.cacheWrite),
	countText(s.tokens?.cacheRead),
	countText(s.tokens?.output),
	pctText(hitRate(s.tokens)),
	pctText(writeRatio(s.tokens)),
	countText(s.turns),
	countText(s.peakContext),
];

const ticketSums = (t: Ticket): Sums => ({
	usd: t.costUsd,
	tokens: ticketTokens(t),
	...sumContextStats(ticketSessions(t)),
});

/** The columns; the last nine show figures()'s texts. */
const BASE_COLS: TableCol<Ticket>[] = [
	{
		key: "id",
		label: "ID",
		value: (t) => t.id,
		cell: (t) => ticketRef(t.id),
		className: "usage-id",
	},
	{
		key: "title",
		label: "Title",
		text: true,
		value: (t) => t.title,
		className: "usage-title",
	},
	{
		key: "status",
		label: "Status",
		text: true,
		value: (t) => STATUS[t.status],
	},
	{
		key: "weight",
		label: "Weight",
		text: true,
		value: (t) => t.weight,
		cell: (t) => (t.weight === "heavy" ? "Heavy" : "Light"),
	},
	{ key: "cost", label: "Cost", value: (t) => t.costUsd },
	{ key: "input", label: "Input", value: (t) => ticketTokens(t)?.input },
	{
		key: "cacheWrite",
		label: "Cache write",
		value: (t) => ticketTokens(t)?.cacheWrite,
	},
	{
		key: "cacheRead",
		label: "Cache read",
		value: (t) => ticketTokens(t)?.cacheRead,
	},
	{ key: "output", label: "Output", value: (t) => ticketTokens(t)?.output },
	{ key: "hit", label: "Hit rate", value: (t) => hitRate(ticketTokens(t)) },
	{
		key: "write",
		label: "Write ratio",
		value: (t) => writeRatio(ticketTokens(t)),
	},
	{ key: "turns", label: "Turns", value: (t) => ticketSums(t).turns },
	{
		key: "peak",
		label: "Peak context",
		value: (t) => ticketSums(t).peakContext,
	},
];
const COLS = BASE_COLS.map((c, i) =>
	i < 4 ? c : { ...c, cell: (t: Ticket) => figures(ticketSums(t))[i - 4] },
);

/**
 * <fox-usage>: the 用量 tab (FOX-98, `#/usage`). Every ticket's cost, tokens
 * (input, cache write, cache read, output), hit rate (cacheRead ÷ all
 * input), write ratio (cacheWrite ÷ all input), turns and peak context
 * (FOX-114: summed, the largest), from
 * /admin/api/tickets; a ticket row opens its sessions' shares. Three
 * summary rows on top: the listed tickets, every planner in range (from
 * /admin/api/usage) and both. The time filter (by a ticket's updatedAt,
 * a planner's last activity) starts at the last 30 days on every load.
 * The table, its sort (default the newest id first) and open rows are an
 * `<fox-table>` (FOX-103).
 */
export class FoxUsage extends HTMLElement {
	readonly #tickets: Api = api("/admin/api/tickets");
	readonly #usage: Api = api("/admin/api/usage");
	readonly #toasts = new ToastFeed(this);
	#built = false;
	#loads = 0;
	#list: Ticket[] = [];
	#planners: PlannerUsage[] = [];
	#days: number = RANGES[0].days;
	readonly #range = el(
		"select",
		{ "aria-label": "Time range" },
		...RANGES.map((r) => el("option", { value: r.value }, r.label)),
	);
	readonly #table = el("fox-table") as FoxTable<Ticket>;

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.classList.add("pane", "usage");
		this.#range.onchange = () => {
			this.#days =
				RANGES.find((r) => r.value === this.#range.value)?.days ??
				RANGES[0].days;
			this.#render();
		};
		const table = this.#table;
		table.columns = COLS;
		table.rowKey = (t) => t.id;
		table.sort = { key: "id", dir: -1 };
		table.tieBreak = (a, b) => b.id - a.id;
		table.expand = (t) => ticketSessions(t).map(sessionRow);
		this.replaceChildren(
			el("h2", {}, "Usage"),
			el(
				"p.sub",
				{},
				"Tokens and cost of each ticket's sessions and of all planners. Hit rate = cache read ÷ all input; write ratio = cache write ÷ all input (all input = input + cache write + cache read). Turns = API responses of a session's main line (summed over sessions); peak context = the largest all input of one response.",
			),
			el("fox-field", { label: "Range " }, this.#range),
			el("div.usage-scroll", {}, table),
			this.#toasts.toast,
		);
		this.#render();
	}

	/** Reads tickets and planners again (the tab shows, or its button). */
	async load() {
		const n = ++this.#loads;
		try {
			const [t, u] = await Promise.all([
				this.#tickets<{ tickets: Ticket[] }>("GET"),
				this.#usage<{ planners: PlannerUsage[] }>("GET"),
			]);
			if (n !== this.#loads) return;
			this.#list = t.tickets;
			this.#planners = u.planners;
			this.#toasts.failure("");
		} catch (e) {
			if (n !== this.#loads) return;
			this.#toasts.failure((e as Error).message);
		}
		this.#render();
	}

	#inRange(iso: string) {
		const at = Date.parse(iso);
		return !(Date.now() - at > this.#days * DAY);
	}

	#render() {
		if (!this.#built) return;
		const inRange = (t: Ticket) => this.#inRange(t.updatedAt);
		const tickets = this.#list.filter(inRange);
		const ticketSum = sum(tickets.map(ticketSums));
		const plannerSum = sum(this.#planners.filter((p) => this.#inRange(p.at)));
		const summary = (label: string, s: Sums) => ({
			label,
			span: 4,
			cells: figures(s),
		});
		this.#table.summary = [
			summary("Tickets total", ticketSum),
			summary("Planners (all)", plannerSum),
			summary("All total", sum([ticketSum, plannerSum])),
		];
		this.#table.filter = inRange;
		this.#table.rows = this.#list;
	}
}

/** A session's share of a ticket, as a child row under it. */
function sessionRow(s: SessionUsage): HTMLTableRowElement {
	return el(
		"tr.usage-session",
		{},
		el("td.usage-role", {}, s.role),
		el("td.usage-sid", {}, s.session.slice(0, 8)),
		el("td"),
		el("td"),
		...figures(s).map((text) => el("td.num", {}, text)),
	);
}

customElements.define("fox-usage", FoxUsage);

declare global {
	interface HTMLElementTagNameMap {
		"fox-usage": FoxUsage;
	}
}
