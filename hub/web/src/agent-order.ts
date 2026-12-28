/**
 * <fox-agent-order>: the owner's order of the agents of every runner
 * (FOX-178), the order the scheduler offers a new ticket in. A row is dragged
 * by its grip, or moved with ↑ / ↓ while focused. It fires `fox-agent-order`
 * (detail: the new order); its host saves it and sets `agents` again.
 */
import type { AgentRef } from "../../../shared/src/index.ts";
import { sameAgent } from "../../../shared/src/index.ts";
import { el, icon } from "./dom.ts";
import { Sortable } from "./sortable.ts";

/** One agent of the order, as its row shows it. */
export interface AgentOrderRow extends Required<AgentRef> {
	/** Its runner's name. */
	name: string;
	/** Its account's email, when known. */
	email?: string;
}

export class FoxAgentOrder extends HTMLElement {
	readonly #list = el("ol.agent-order");
	readonly #rows = new Map<string, HTMLLIElement>();
	#agents: readonly AgentOrderRow[] = [];
	readonly #sort = new Sortable<HTMLLIElement>({
		list: this.#list,
		row: "li",
		focus: "li",
		moved: (rows) => this.#moved(rows),
		redraw: () => this.#render(),
	});

	/** The agents in the owner's order. */
	set agents(a: readonly AgentOrderRow[]) {
		this.#agents = a;
		this.#render();
	}
	get agents(): readonly AgentOrderRow[] {
		return this.#agents;
	}

	connectedCallback() {
		if (!this.#list.isConnected) this.append(this.#list);
	}

	#moved(rows: HTMLLIElement[]) {
		const order = rows.flatMap(
			(r) => this.#agents.find((a) => this.#rows.get(keyOf(a)) === r) ?? [],
		);
		if (order.every((a, i) => sameAgent(a, this.#agents[i]))) return;
		this.#agents = order;
		this.dispatchEvent(
			new CustomEvent<Required<AgentRef>[]>("fox-agent-order", {
				detail: order.map(({ runner, agent }) => ({ runner, agent })),
			}),
		);
	}

	#render() {
		const rows = this.#agents.map((a) => {
			const key = keyOf(a);
			let row = this.#rows.get(key);
			if (!row) {
				row = el("li", { tabindex: "0" });
				row.dataset.runner = a.runner;
				row.dataset.agent = a.agent;
				this.#rows.set(key, row);
			}
			// Drawn again only when its text changed: a drag holds its grip.
			const text = [a.name, a.agent, a.email ?? ""].join("\n");
			if (row.dataset.text !== text) {
				row.dataset.text = text;
				row.replaceChildren(
					el(
						"span.grip",
						{ role: "img", "aria-label": "Drag to reorder" },
						icon("grip-vertical"),
					),
					el("strong", {}, a.name),
					el("span", {}, a.agent),
					el("span.sub", {}, a.email ?? ""),
				);
			}
			return row;
		});
		for (const [key, row] of this.#rows)
			if (!rows.includes(row)) {
				row.remove();
				this.#rows.delete(key);
			}
		this.#sort.place(rows);
	}
}

const keyOf = (a: Required<AgentRef>) => `${a.runner}/${a.agent}`;

customElements.define("fox-agent-order", FoxAgentOrder);

declare global {
	interface HTMLElementTagNameMap {
		"fox-agent-order": FoxAgentOrder;
	}
}
