import {
	type Concept,
	type ConceptVersion,
	dateTimeText,
	MAX_REF_TITLE,
	MAX_REF_WHEN,
	type RefDoc,
	type RefSummary,
} from "../../../shared/src/index.ts";
import { button } from "./concept-goals.ts";
import "./confirm.ts";
import { answer, busyUntil, el, reconcile, setText } from "./dom.ts";
import "./field.ts";
import { formText } from "./form.ts";
import { renderMarkdown } from "./markdown.ts";

/** One earlier version of a concept or a ref (which has a `when`), closed. */
export const versionItem = (v: ConceptVersion & { when?: string }) =>
	el(
		"li",
		{},
		el(
			"details.concept-fold",
			{},
			el("summary", {}, dateTimeText(v.savedAt)),
			el("h3", {}, v.title),
			v.when !== undefined && el("p.sub", {}, v.when),
			el("div.md", {}, ...renderMarkdown(v.text)),
		),
	);

/**
 * A ref's form, hidden until `open`, which shows it in place of `instead`;
 * `save` resolves to whether it worked.
 */
function refForm(
	submit: string,
	save: (r: Pick<RefDoc, "title" | "when" | "text">) => Promise<boolean>,
	instead: HTMLElement,
) {
	const box = (name: string, max: number) =>
		el("input", { name, required: true, maxlength: String(max) });
	const title = box("title", MAX_REF_TITLE);
	const when = box("when", MAX_REF_WHEN);
	// No maxlength: it would cut a long paste without a word; the hub refuses it.
	const text = el("textarea", {
		name: "text",
		required: true,
		rows: "16",
		placeholder: "Markdown",
	});
	const show = (open: boolean) => {
		form.hidden = !open;
		instead.hidden = open;
	};
	const form = el(
		"fox-form",
		{ hidden: true },
		el("fox-field", { label: "Ref title", required: true }, title),
		el("fox-field", { label: "When to read", required: true }, when),
		el("fox-field", { label: "Ref text", required: true }, text),
		el(
			"div.concept-actions",
			{},
			el("button.primary", { type: "submit" }, submit),
			button("Cancel", () => show(false)),
		),
	);
	form.submit = async (d) => {
		const saved = await save({
			title: formText(d, "title"),
			when: formText(d, "when"),
			text: formText(d, "text"),
		});
		if (saved) show(false);
	};
	const open = (r?: RefDoc) => {
		title.value = r?.title ?? "";
		when.value = r?.when ?? "";
		text.value = r?.text ?? "";
		show(true);
		title.focus();
	};
	return { form, open };
}

interface Row {
	li: HTMLElement;
	/** The ref as the concept now lists it. */
	draw(r: RefSummary): void;
}

/**
 * <fox-concept-refs>: one concept's refs (FOX-272), each opening to its text
 * and its earlier versions, with Edit and Delete, and a form to add one. The
 * concept carries no texts: a row reads its own while it is open. The page
 * sets `concept` (again on every change; what is being typed stays) and two
 * callbacks for requests under the concept's `/refs`: `send` makes a change
 * and resolves to whether it worked, `read` answers undefined on a failure.
 */
export class FoxConceptRefs extends HTMLElement {
	send!: (method: string, path: string, body?: object) => Promise<boolean>;
	read!: <T>(path: string) => Promise<T | undefined>;
	readonly #rows = new Map<string, Row>();
	readonly #list = el("ul.concept-refs", { "aria-label": "Refs" });
	#built = false;

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.classList.add("concept-part");
		const fresh = button("New ref", () => add.open());
		const add = refForm("Add ref", (r) => this.send("POST", "", r), fresh);
		this.append(el("h3", {}, "Refs"), this.#list, fresh, add.form);
	}

	set concept(c: Concept) {
		for (const id of this.#rows.keys())
			if (!c.refs.some((r) => r.id === id)) this.#rows.delete(id);
		reconcile(
			this.#list,
			c.refs.map((r) => {
				let row = this.#rows.get(r.id);
				if (!row) {
					row = this.#row(r.id);
					this.#rows.set(r.id, row);
				}
				row.draw(r);
				return row.li;
			}),
		);
	}

	#row(id: string): Row {
		const path = `/${id}`;
		const title = el("span");
		const when = el("span.sub");
		const body = el("div.md");
		const versions = this.#versions(path);
		const text = el(
			"details.concept-fold",
			{},
			el("summary", {}, el("strong", {}, `${id} `), title, " ", when),
			body,
			versions.fold,
		);
		/** The version the ref is at, and the one `body` shows. */
		let rev = 0;
		let shown = 0;
		const load = async () => {
			if (!text.open || shown === rev) return;
			const r = await this.read<{ ref: RefDoc }>(path);
			// An answer that comes late must not cover a newer one.
			if (!r || r.ref.rev <= shown) return;
			shown = r.ref.rev;
			body.replaceChildren(...renderMarkdown(r.ref.text));
		};
		text.ontoggle = () => void load();

		let editing = 0;
		const startEdit = async () => {
			const r = await this.read<{ ref: RefDoc }>(path);
			if (!r) return;
			editing = r.ref.rev;
			edit.open(r.ref);
		};
		const remove = el("fox-confirm", {
			label: `Delete ${id}`,
			confirm: "Confirm delete",
			cancel: "Cancel",
			variant: "danger",
			small: true,
		});
		remove.addEventListener("fox-confirm", (e) =>
			answer(e, this.send("DELETE", path)),
		);
		const actions = el(
			"div.concept-actions",
			{},
			button(`Edit ${id}`, (b) => void busyUntil(b, startEdit())),
			remove,
		);
		const edit = refForm(
			"Save ref",
			(r) => this.send("PUT", path, { ...r, rev: editing }),
			actions,
		);
		return {
			li: el("li", {}, text, actions, edit.form),
			draw: (r) => {
				setText(title, r.title);
				setText(when, r.when);
				if (r.rev === rev) return;
				rev = r.rev;
				void load();
				void versions.load();
			},
		};
	}

	/** The ref at `path`'s earlier versions, asked for only while open. */
	#versions(path: string) {
		// A version never changes: its item is built once, newer ones go on top.
		const listed = new Set<number>();
		const list = el("ul.concept-versions", {
			"aria-label": "Earlier versions",
		});
		const none = el("p.sub", { hidden: true }, "None yet");
		const fold = el(
			"details.concept-fold",
			{},
			el("summary", {}, "Earlier versions"),
			none,
			list,
		);
		const load = async () => {
			if (!fold.open) return;
			const r = await this.read<{ versions: RefDoc[] }>(`${path}/versions`);
			if (!r) return;
			for (const v of r.versions.toReversed()) {
				if (listed.has(v.rev)) continue;
				listed.add(v.rev);
				list.prepend(versionItem(v));
			}
			none.hidden = listed.size > 0;
		};
		fold.ontoggle = () => void load();
		return { fold, load };
	}
}

customElements.define("fox-concept-refs", FoxConceptRefs);

declare global {
	interface HTMLElementTagNameMap {
		"fox-concept-refs": FoxConceptRefs;
	}
}
