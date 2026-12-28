import { el } from "./dom.ts";
import { highlightLine, langOf } from "./highlight.ts";
import { plural } from "./plural.ts";
import { type ToolDiff, takeLines } from "./tool-diff.ts";

/** Lines shown before the rest folds behind 「展開」. */
const FOLD_LINES = 80;

const SIGN = { add: "+", del: "-", ctx: " " } as const;

/**
 * <fox-diff>: an Edit / Write tool call's diff (FOX-11): the file path,
 * 「未套用」 when the tool failed, then rows of old / new line number, sign
 * and the line, coloured by the path's extension. Past FOLD_LINES the rest
 * is folded; its rows are built only when unfolded. Setting `diff` again
 * redraws (未套用 alone touches only the head), keeping an unfold and a
 * focus inside.
 */
export class FoxDiff extends HTMLElement {
	#diff?: ToolDiff;
	#unfolded = false;
	#built = false;

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.#render();
	}

	set diff(d: ToolDiff) {
		const old = this.#diff;
		// An unusable result leaves the same diff: nothing to redraw.
		if (d === old) return;
		this.#diff = d;
		if (!this.#built) return;
		if (old && old.hunks === d.hunks)
			this.querySelector(".diff-head")?.replaceWith(this.#head(d));
		else this.#render();
	}

	#head(d: ToolDiff): HTMLElement {
		return el(
			"div.diff-head",
			{},
			el("span.diff-path", {}, d.path),
			d.unapplied && el("span.diff-unapplied", {}, "Not applied"),
		);
	}

	#render() {
		const d = this.#diff;
		if (!d) return;
		// Nodes are replaced: a focus inside goes to the same part again
		// (the 展開 button if there still is one, else the rows).
		const active = document.activeElement;
		const focused = active && this.contains(active);
		const onMore = active?.classList.contains("diff-more");
		const lang = langOf(d.path);
		const shown = takeLines(
			d.hunks,
			this.#unfolded ? Number.POSITIVE_INFINITY : FOLD_LINES,
		);
		const body = el("div.diff-body", { tabindex: "-1" });
		shown.hunks.forEach((h, i) => {
			if (i > 0) body.append(el("div.diff-gap", {}, "⋯"));
			for (const l of h)
				body.append(
					el(
						`div.diff-line.${l.kind}`,
						{},
						el("span.ln-old", {}, String(l.old ?? "")),
						el("span.ln-new", {}, String(l.new ?? "")),
						el("span.diff-sign", {}, SIGN[l.kind]),
						el("span.diff-code", {}, ...highlightLine(lang, l.text)),
					),
				);
		});
		if (!shown.hunks.length)
			body.append(el("div.diff-gap", {}, "(no changes)"));
		this.replaceChildren(this.#head(d), body);
		let more: HTMLButtonElement | undefined;
		if (shown.rest > 0) {
			more = el(
				"button.diff-more.small",
				{ type: "button" },
				`Show ${plural(shown.rest, "more line")}`,
			);
			more.onclick = () => {
				this.#unfolded = true;
				this.#render();
			};
			this.append(more);
		}
		if (d.omitted !== undefined)
			this.append(
				el(
					"div.meta",
					{},
					`(${plural(d.omitted, "more line")} too long, left out)`,
				),
			);
		if (focused) (onMore && more ? more : body).focus({ preventScroll: true });
	}
}

customElements.define("fox-diff", FoxDiff);

declare global {
	interface HTMLElementTagNameMap {
		"fox-diff": FoxDiff;
	}
}
