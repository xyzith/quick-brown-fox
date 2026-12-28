import {
	type AgentCaps,
	type AgentView,
	DRAW_KINDS,
	type RunnerCaps,
	type RunnerId,
} from "../../../shared/src/index.ts";
import { busyUntil, el, request } from "./dom.ts";

/** An agent as the matrix needs it (`GET /admin/api/runners` lists them so). */
export type MatrixAgent = Pick<AgentView, "id" | "kind" | "caps">;

/** One runner's rows. */
export interface MatrixRunner {
	id: RunnerId;
	name: string;
	agents: readonly MatrixAgent[];
	caps: RunnerCaps;
}

/** One setting: an agent's, or the runner's own (no `agent`). */
interface Ability {
	runner: RunnerId;
	agent?: string;
	name: keyof AgentCaps | keyof RunnerCaps;
}
export type AbilityChange = Ability & { on: boolean };

/** A setting's cell. */
interface Cell {
	ability: Ability;
	box: HTMLInputElement;
}

/** The columns, in order: each agent's abilities, then the runner's. */
const AGENT_COLUMNS: [keyof AgentCaps, string][] = [
	["tickets", "Tickets"],
	["chat", "Chat"],
	["art", "Art"],
	["draw", "Draw"],
];
const RUNNER_COLUMNS: [keyof RunnerCaps, string][] = [
	["test-unit", "Unit tests"],
	["test-e2e", "E2E tests"],
];

const applies = (a: MatrixAgent, name: keyof AgentCaps) =>
	name !== "draw" || DRAW_KINDS.includes(a.kind);

/**
 * <fox-ability-matrix>: what every agent takes, in one table on the Runner
 * tab (FOX-224): a row per agent, grouped by runner, and a column per
 * ability. A checkbox saves at once; an ability an agent cannot have (Draw
 * of a Claude agent) has none. Unit tests and E2E tests are the runner's,
 * so its agents share one cell. A column's header turns that ability on
 * for all, or off once all have it; an agent's header does so for the
 * agent's own abilities. Scrolls sideways in its own box, the agents'
 * column staying in view.
 *
 * `<fox-runners>` sets `runners`; the element fires `fox-abilities`
 * (AbilityChange[]) with `request` and shows the hub's values again once
 * that settles. The rows are rebuilt only when the runners, their names or
 * their agents change.
 */
export class FoxAbilityMatrix extends HTMLElement {
	#built = false;
	#runners: readonly MatrixRunner[] = [];
	#rowsKey = "";
	#cells: Cell[] = [];
	readonly #table = el("table");
	readonly #columns = new Map<string, HTMLButtonElement>();

	set runners(r: readonly MatrixRunner[]) {
		this.#runners = r;
		this.#render();
	}

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		const heads = [...AGENT_COLUMNS, ...RUNNER_COLUMNS].map(([name, label]) => {
			const b = this.#toggle(
				label,
				`Turn ${label} on for all, or off when all have it`,
				(a) => a.name === name,
			);
			this.#columns.set(name, b);
			return el("th", { scope: "col" }, b);
		});
		this.#table.append(
			el(
				"thead",
				{},
				el("tr", {}, el("th", { scope: "col" }, "Agent"), ...heads),
			),
		);
		this.replaceChildren(
			el(
				"div.ability-scroll",
				{ tabindex: "0", role: "region", "aria-label": "Abilities" },
				this.#table,
			),
		);
		this.#render();
	}

	/** A header button: all of its cells on, or all off when they are on. */
	#toggle(
		label: string,
		title: string,
		has: (a: Ability) => boolean,
	): HTMLButtonElement {
		const b = el("button.plain", { title }, label);
		b.onclick = () => {
			const cells = this.#cells.filter((c) => has(c.ability));
			// By what the boxes show, so one being saved counts with its new value.
			const on = !cells.every((c) => c.box.checked);
			void busyUntil(
				b,
				this.#save(
					cells.filter((c) => c.box.checked !== on),
					on,
				),
			);
		};
		return b;
	}

	/**
	 * The boxes show the new value, off, while the hub saves it; then the
	 * hub's again. Never rejects: `<fox-runners>` says why one was refused.
	 */
	async #save(cells: Cell[], on: boolean) {
		for (const { box } of cells) {
			box.checked = on;
			box.disabled = true;
		}
		await request<AbilityChange[]>(
			this,
			"fox-abilities",
			cells.map((c) => ({ ...c.ability, on })),
		);
		for (const { box } of cells) box.disabled = false;
		this.#render();
	}

	#box(ability: Ability, label: string): HTMLInputElement {
		const box = el("input", { type: "checkbox", "aria-label": label });
		const cell: Cell = { ability, box };
		box.onchange = () => void this.#save([cell], box.checked);
		this.#cells.push(cell);
		return box;
	}

	/** A runner's rows: its name, then its agents (one row says it has none). */
	#group(r: MatrixRunner): HTMLElement {
		const span = String(Math.max(r.agents.length, 1));
		const shared = RUNNER_COLUMNS.map(([name, label]) =>
			el(
				"td",
				{ rowspan: span },
				this.#box({ runner: r.id, name }, `${label}: ${r.name}`),
			),
		);
		const rows = r.agents.map((a) =>
			el(
				"tr",
				{},
				el(
					"th",
					{ scope: "row" },
					this.#toggle(
						`${a.kind} · ${a.id}`,
						"Turn all of this agent's abilities on, or off when all are on",
						(x) => x.runner === r.id && x.agent === a.id,
					),
				),
				...AGENT_COLUMNS.map(([name, label]) =>
					el(
						"td",
						{},
						...(applies(a, name)
							? [
									this.#box(
										{ runner: r.id, agent: a.id, name },
										`${label}: ${a.id} on ${r.name}`,
									),
								]
							: []),
					),
				),
			),
		);
		if (!rows.length)
			rows.push(
				el(
					"tr",
					{},
					el("th.sub", { scope: "row" }, "No agents yet"),
					...AGENT_COLUMNS.map(() => el("td")),
				),
			);
		rows[0].append(...shared);
		const columns = AGENT_COLUMNS.length + RUNNER_COLUMNS.length;
		return el(
			"tbody",
			{},
			el(
				"tr.ability-runner",
				{},
				el("th", { scope: "rowgroup" }, r.name),
				el("td", { colspan: String(columns) }),
			),
			...rows,
		);
	}

	#render() {
		if (!this.#built) return;
		this.hidden = this.#runners.length === 0;
		const key = JSON.stringify(
			this.#runners.map((r) => [
				r.id,
				r.name,
				r.agents.map((a) => [a.id, a.kind]),
			]),
		);
		if (key !== this.#rowsKey) {
			this.#rowsKey = key;
			this.#cells = [];
			for (const body of [...this.#table.tBodies]) body.remove();
			this.#table.append(...this.#runners.map((r) => this.#group(r)));
		}
		// The hub's word, except on a box whose change is being saved.
		for (const { ability, box } of this.#cells)
			if (!box.disabled) box.checked = this.#isOn(ability);
		for (const [name, b] of this.#columns)
			if (b.ariaBusy !== "true")
				b.disabled = !this.#cells.some((c) => c.ability.name === name);
	}

	/** What the hub says. */
	#isOn({ runner, agent, name }: Ability): boolean {
		const r = this.#runners.find((x) => x.id === runner);
		const caps: Partial<Record<Ability["name"], boolean>> | undefined =
			agent === undefined
				? r?.caps
				: r?.agents.find((a) => a.id === agent)?.caps;
		return caps?.[name] === true;
	}
}

customElements.define("fox-ability-matrix", FoxAbilityMatrix);

declare global {
	interface HTMLElementTagNameMap {
		"fox-ability-matrix": FoxAbilityMatrix;
	}
	interface HTMLElementEventMap {
		"fox-abilities": CustomEvent<AbilityChange[]>;
	}
}
