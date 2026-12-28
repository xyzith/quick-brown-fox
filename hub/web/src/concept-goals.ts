import {
	type Concept,
	type Goal,
	MAX_GOAL_TEXT,
} from "../../../shared/src/index.ts";
import { busyUntil, el, reconcile, setText } from "./dom.ts";
import "./field.ts";
import { formText } from "./form.ts";

const goalBox = (name: string) =>
	el("input", { name, required: true, maxlength: String(MAX_GOAL_TEXT) });

/** A small button, as a concept's goals and refs have them. */
export const button = (
	label: string,
	onclick: (b: HTMLButtonElement) => void,
) => {
	const b = el("button.small", { type: "button" }, label);
	b.onclick = () => onclick(b);
	return b;
};

interface Row {
	li: HTMLElement;
	check: HTMLInputElement;
	text: HTMLElement;
}

/**
 * <fox-concept-goals>: one concept's goals (FOX-215), each with a checkbox,
 * Edit and Delete, and a box to add one. The done ones are under a closed
 * 「Done (N)」 (FOX-235). The page sets `concept` (again on
 * every change; what is being typed stays) and `send`, which makes one
 * request under the concept's `/goals` and resolves to whether it worked.
 */
export class FoxConceptGoals extends HTMLElement {
	send!: (method: string, path: string, body?: object) => Promise<boolean>;
	#goals: Goal[] = [];
	readonly #rows = new Map<string, Row>();
	readonly #list = el("ul.concept-goals", { "aria-label": "Goals" });
	readonly #doneCount = el("summary");
	readonly #doneList = el("ul.concept-goals", { "aria-label": "Done goals" });
	readonly #done = el(
		"details.concept-fold",
		{ hidden: true },
		this.#doneCount,
		this.#doneList,
	);
	readonly #add = el(
		"fox-form",
		{},
		el("fox-field", { label: "New goal" }, goalBox("goal")),
		el("button", { type: "submit" }, "Add goal"),
	);
	#built = false;

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.classList.add("concept-part");
		this.#add.submit = async (d) => {
			if (await this.send("POST", "", { text: formText(d, "goal") }))
				this.#add.form.reset();
		};
		this.append(el("h3", {}, "Goals"), this.#list, this.#done, this.#add);
	}

	set concept(c: Concept) {
		this.#goals = c.goals;
		for (const id of this.#rows.keys())
			if (!c.goals.some((g) => g.id === id)) this.#rows.delete(id);
		const { open = [], done = [] } = Object.groupBy(c.goals, (g) =>
			g.done ? "done" : "open",
		);
		reconcile(
			this.#list,
			open.map((g) => this.#shown(g)),
		);
		reconcile(
			this.#doneList,
			done.map((g) => this.#shown(g)),
		);
		setText(this.#doneCount, `Done (${done.length})`);
		this.#done.hidden = !done.length;
	}

	/** Goal `g`'s row as it is now. */
	#shown(g: Goal) {
		let row = this.#rows.get(g.id);
		if (!row) {
			row = this.#row(g.id);
			this.#rows.set(g.id, row);
		}
		setText(row.text, g.text);
		row.check.checked = g.done;
		return row.li;
	}

	#row(id: string): Row {
		const path = `/${id}`;
		const check = el("input", { type: "checkbox" });
		check.onchange = async () => {
			// Refused: back to what is stored.
			if (!(await this.send("PUT", path, { done: check.checked })))
				check.checked = !check.checked;
		};
		const text = el("span");
		const box = goalBox("text");
		const form = el(
			"fox-form",
			{ hidden: true },
			el("fox-field", { label: "Goal text" }, box),
			el(
				"div.concept-actions",
				{},
				el("button.primary", { type: "submit" }, "Save goal"),
				button("Cancel", () => show(false)),
			),
		);
		const edit = button("Edit", () => {
			box.value = this.#goals.find((g) => g.id === id)?.text ?? "";
			show(true);
			box.focus();
		});
		const remove = button("Delete", (b) => {
			void busyUntil(b, this.send("DELETE", path));
		});
		edit.ariaLabel = `Edit ${id}`;
		remove.ariaLabel = `Delete ${id}`;
		const head = el(
			"div.concept-goal",
			{},
			el("label", {}, check, el("strong", {}, id), text),
			edit,
			remove,
		);
		const show = (editing: boolean) => {
			head.hidden = editing;
			form.hidden = !editing;
		};
		form.submit = async (d) => {
			if (await this.send("PUT", path, { text: formText(d, "text") }))
				show(false);
		};
		return { li: el("li", {}, head, form), check, text };
	}
}

customElements.define("fox-concept-goals", FoxConceptGoals);

declare global {
	interface HTMLElementTagNameMap {
		"fox-concept-goals": FoxConceptGoals;
	}
}
