import type { SlashCommand } from "../../../shared/src/index.ts";
import { el } from "./dom.ts";
import "./listbox.ts";
import type { FoxListbox } from "./listbox.ts";

/** Rows the dropdown shows at most. */
const MAX_ITEMS = 50;

/**
 * The slash token under the caret: `/xyz` as the message's first token
 * (leading space allowed) with the caret inside it. `start`/`end` bound the
 * token including its `/`; `query` is the text between `/` and the caret.
 */
export function slashToken(
	value: string,
	caret: number,
): { start: number; end: number; query: string } | undefined {
	const start = value.length - value.trimStart().length;
	if (value[start] !== "/") return undefined;
	const end =
		start + 1 + (/^\S*/.exec(value.slice(start + 1))?.[0].length ?? 0);
	if (caret <= start || caret > end) return undefined;
	return { start, end, query: value.slice(start + 1, caret) };
}

/** Prefix matches first, then names containing the query; case-insensitive. */
export function matchCommands(
	commands: SlashCommand[],
	query: string,
): SlashCommand[] {
	const q = query.toLowerCase();
	const pre: SlashCommand[] = [];
	const mid: SlashCommand[] = [];
	for (const c of commands) {
		const n = c.name.toLowerCase();
		if (n.startsWith(q)) pre.push(c);
		else if (q && n.includes(q)) mid.push(c);
	}
	return [...pre, ...mid].slice(0, MAX_ITEMS);
}

export interface ComposerDeps {
	/** The cwd's slash commands; a rejection only means no completion. */
	commands?: () => Promise<SlashCommand[]>;
}

/**
 * The chat box's slash command completion, while the caret is in the first
 * token. While the dropdown is open, Enter / Tab (Ctrl/⌘+Enter too)
 * complete the selected command and never send: the key is
 * `preventDefault`ed, which the box's <fox-form> skips. Closed, Ctrl/⌘+Enter
 * is the form's (it submits). The box grows by CSS (field-sizing).
 * The dropdown is a <fox-listbox> (FOX-92): it keeps the active command,
 * ↑↓ and the textarea's `aria-activedescendant`; the input keeps the focus.
 */
export class Composer {
	readonly input: HTMLTextAreaElement;
	/** Put this next to the input (inside a positioned wrapper). */
	readonly menu: FoxListbox;
	readonly #deps: ComposerDeps;
	#commands?: SlashCommand[];
	#loading?: Promise<void>;
	#failed = false;
	#shown: SlashCommand[] = [];

	constructor(input: HTMLTextAreaElement, deps: ComposerDeps) {
		this.input = input;
		this.#deps = deps;
		this.menu = el("fox-listbox.slash-menu");
		this.menu.hidden = true;
		this.menu.owner = input;
		this.menu.addEventListener("fox-listbox-pick", (e) =>
			this.complete(e.detail),
		);
		input.oninput = () => this.update();
		input.onclick = () => this.update();
		input.onkeyup = (e) => {
			if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key))
				this.update();
		};
		input.onblur = () => this.close();
		input.onkeydown = (e) => this.#key(e);
	}

	get open(): boolean {
		return this.menu.open;
	}
	/** Commands in the dropdown now, in order. */
	get shown(): readonly SlashCommand[] {
		return this.open ? this.#shown : [];
	}
	get active(): number {
		return this.menu.active;
	}

	/** Re-read value and caret: open, filter or close the dropdown. */
	update() {
		const tok = slashToken(this.input.value, this.input.selectionStart ?? 0);
		if (!tok || this.input.disabled) return this.close();
		if (!this.#commands) {
			this.close();
			if (!this.#failed && this.#deps.commands && !this.#loading)
				this.#loading = this.#deps.commands().then(
					(c) => {
						this.#commands = c;
						this.#loading = undefined;
						this.update();
					},
					() => {
						this.#failed = true;
						this.#loading = undefined;
					},
				);
			return;
		}
		const shown = matchCommands(this.#commands, tok.query);
		if (!shown.length) return this.close();
		const keep = this.shown[this.menu.active]?.name;
		this.#shown = shown;
		this.menu.items = shown.map((c) =>
			el(
				"span.slash-item",
				{},
				el("span.slash-name", {}, `/${c.name}`),
				c.argumentHint ? el("span.slash-hint", {}, ` ${c.argumentHint}`) : "",
				c.description ? el("span.slash-desc", {}, c.description) : "",
			),
		);
		this.menu.show(shown.findIndex((c) => c.name === keep));
	}

	/** Settles once a pending command list request did (tests). */
	async loaded(): Promise<void> {
		await this.#loading;
	}

	close() {
		this.menu.hide();
		this.menu.items = [];
		this.#shown = [];
	}

	/** Put the `i`th shown command in place of the slash token. */
	complete(i = this.menu.active) {
		const c = this.#shown[i];
		const v = this.input.value;
		const tok = slashToken(v, this.input.selectionStart ?? 0);
		if (!c || !tok) return this.close();
		const rest = v.slice(tok.end);
		const sep = rest.startsWith(" ") || rest.startsWith("\n") ? "" : " ";
		const head = `${v.slice(0, tok.start)}/${c.name}${sep}`;
		this.input.value = head + rest;
		const caret = head.length + (sep ? 0 : 1);
		this.input.setSelectionRange(caret, caret);
		this.close();
	}

	#key(e: KeyboardEvent) {
		if (e.isComposing || !this.open) return;
		// Enter is the list's (a pick completes); Tab completes too.
		if (this.menu.key(e)) return;
		if (e.key === "Tab") {
			e.preventDefault();
			this.complete();
		} else if (e.key === "Escape") {
			e.preventDefault();
			this.close();
		}
	}
}
