import { closeCardOf } from "./keyword-stack.ts";
import type { Dictionary, Keyword } from "./keywords.ts";

/** <fox-keyword>: a keyword in a text, made by `markKeywords`; `keyword-stack.ts` opens its card. */
export class FoxKeyword extends HTMLElement {
	keyword?: Keyword;
	/** What the card's own text is marked with. */
	dictionary?: Dictionary;

	connectedCallback() {
		this.tabIndex = 0;
		this.role = "button";
		this.ariaHasPopup = "dialog";
		this.ariaExpanded = "false";
	}

	disconnectedCallback() {
		closeCardOf(this);
	}
}

customElements.define("fox-keyword", FoxKeyword);

declare global {
	interface HTMLElementTagNameMap {
		"fox-keyword": FoxKeyword;
	}
}
