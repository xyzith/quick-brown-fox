/**
 * <fox-resource-pick>: the owner's answer about one resource of an art
 * ticket's round (FOX-292): its candidates, what to do with them, and a
 * comment. It goes in a <fox-form>, whose check names the resource in what is
 * missing: call `prepare` before that check, read `answer` after it. Nothing
 * filled in = "No answer yet".
 */
import type {
	BlockerImage,
	PictureLink,
	ResourceAnswer,
	ResourceGroup,
} from "../../../shared/src/index.ts";
import { el } from "./dom.ts";
import "./field.ts";
import "./thumbs.ts";

/** The actions; "" leaves the resource unanswered. */
const ACTIONS: [ResourceAnswer["action"] | "", string][] = [
	["use", "Use this one"],
	["change", "Change this one"],
	["redraw", "None of these, redraw"],
	["", "No answer yet"],
];

const checked = (radios: HTMLInputElement[]) =>
	radios.find((r) => r.checked)?.value;

export class FoxResourcePick extends HTMLElement {
	/** Set both before it is connected. */
	group: ResourceGroup = { name: "", first: 1, count: 0 };
	images: BlockerImage<PictureLink>[] = [];
	readonly box = el("textarea", { rows: "2" });
	#actions: HTMLInputElement[] = [];
	#picks: HTMLInputElement[] = [];
	#built = false;

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		const { name, first, count } = this.group;
		// Radio names are the form's: one set per resource.
		this.#picks = Array.from({ length: count }, (_, i) =>
			el("input", {
				type: "radio",
				name: `pick-${first}`,
				value: String(first + i),
				"data-missing": `${name}: pick an image first`,
			}),
		);
		this.#actions = ACTIONS.map(([value]) =>
			el("input", {
				type: "radio",
				name: `action-${first}`,
				value,
				required: true,
				"data-missing": `${name}: choose what to do with it (a comment needs an action)`,
			}),
		);
		const skip = this.#actions[ACTIONS.length - 1];
		skip.checked = true;
		skip.onchange = () => {
			for (const p of this.#picks) p.checked = false;
		};
		// An answer begun without an action must not pass for none given.
		const begun = () => {
			skip.checked = false;
		};
		for (const p of this.#picks) p.onchange = begun;
		this.box.oninput = () => {
			if (this.box.value.trim()) begun();
		};
		const thumbs = Object.assign(el("fox-thumbs"), {
			numbered: "Image" as const,
			first,
			images: this.images,
		});
		this.append(
			el(
				"fieldset.resource",
				{},
				el("legend", {}, name),
				thumbs,
				el(
					"div.picks",
					{},
					...this.#picks.map((p) => el("label", {}, p, `Image ${p.value}`)),
				),
				el(
					"div.picks",
					{},
					...this.#actions.map((a, i) => el("label", {}, a, ACTIONS[i][1])),
				),
				el("fox-field", { label: "Comment" }, this.box),
			),
		);
	}

	get #action() {
		return checked(this.#actions) as ResourceAnswer["action"] | "" | undefined;
	}

	/** Marks what its action needs as required, for the form's check. */
	prepare() {
		const { name } = this.group;
		// "No answer yet" sends no comment: one still in the box asks for an action.
		if (this.box.value.trim())
			for (const a of this.#actions) if (!a.value) a.checked = false;
		const action = this.#action;
		for (const p of this.#picks)
			p.required = action === "use" || action === "change";
		this.box.required = action === "change" || action === "redraw";
		this.box.dataset.missing =
			action === "change"
				? `${name}: say what to change`
				: `${name}: say why none of them will do`;
	}

	/** What the owner answered; undefined = not yet. */
	get answer(): ResourceAnswer | undefined {
		const action = this.#action;
		if (!action) return undefined;
		const text = this.box.value;
		if (action === "redraw") return { action, text };
		return { action, image: Number(checked(this.#picks)), text };
	}
}

customElements.define("fox-resource-pick", FoxResourcePick);

declare global {
	interface HTMLElementTagNameMap {
		"fox-resource-pick": FoxResourcePick;
	}
}
