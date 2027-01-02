import { el } from "./dom.ts";
import type { Dictionary, Keyword } from "./keywords.ts";
import { markKeywords } from "./mark-keywords.ts";
import { blockNodes } from "./markdown.ts";

/** <fox-keyword-card>: a keyword's names, explanation and pictures. `keyword-stack.ts` places and closes it. */
export class FoxKeywordCard extends HTMLElement {
	show({ names: [name, ...others], says, pictures }: Keyword, d: Dictionary) {
		const loading = () => el("p.sub", {}, "Loading…");
		const text = el("div.md", {}, loading());
		const shown = pictures.map(() => el("div.keyword-picture", {}, loading()));
		this.popover = "manual";
		this.role = "dialog";
		this.ariaLabel = name;
		this.tabIndex = -1;
		this.replaceChildren(
			el(
				"header",
				{},
				el("strong", {}, name),
				...(others.length ? [el("span.sub", {}, others.join(", "))] : []),
			),
			text,
			...shown,
		);
		void fill(text, async () => {
			const nodes = blockNodes(await says());
			markKeywords(nodes, d);
			return nodes;
		});
		shown.forEach((into, i) => {
			void fill(into, async () => [await pictures[i]()]);
		});
	}
}

async function fill(into: HTMLElement, read: () => Promise<Node[]>) {
	try {
		into.replaceChildren(...(await read()));
	} catch (e) {
		into.replaceChildren(el("p.sub.bad", {}, (e as Error).message));
	}
}

customElements.define("fox-keyword-card", FoxKeywordCard);

declare global {
	interface HTMLElementTagNameMap {
		"fox-keyword-card": FoxKeywordCard;
	}
}
