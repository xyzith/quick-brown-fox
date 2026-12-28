import type { InspectItem } from "../../../shared/src/index.ts";
import { el } from "./dom.ts";
import { plural } from "./plural.ts";
import { roleMark } from "./view.ts";

export function stateLabel(s: InspectItem["state"]): string {
	return {
		busy: "Running",
		idle: "Idle",
		waiting: "Needs answer",
		exited: "Ended",
	}[s];
}

/** A busy or waiting session is skipped by 全部關閉 (close is refused mid-turn). */
export const closable = (i: InspectItem) =>
	i.state !== "busy" && i.state !== "waiting";

/** The 全部關閉 review: scope (a manager, or all), then what it found, then the results. */
export interface CloseReview {
	scope?: string;
	items?: InspectItem[];
	results?: string[];
	busy: boolean;
}

/** detail of `fox-close-confirm` and `fox-close-done`. */
export interface CloseScope {
	scope?: string;
}

/**
 * <fox-close-review>: the 全部關閉 pane. Shows what closing would affect
 * (state, branch, uncommitted files, commits not merged) for the page to
 * confirm, then the results. The page sets `review` and does the closing;
 * 確認關閉 fires `fox-close-confirm`, 取消 / 完成 fires `fox-close-done`.
 */
export class FoxCloseReview extends HTMLElement {
	#review: CloseReview = { busy: true };
	#built = false;

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.classList.add("pane", "new", "closing");
		this.#render();
	}

	set review(r: CloseReview) {
		this.#review = r;
		this.#render();
	}
	get review(): CloseReview {
		return this.#review;
	}

	#emit(type: "fox-close-confirm" | "fox-close-done") {
		this.dispatchEvent(
			new CustomEvent<CloseScope>(type, {
				detail: { scope: this.#review.scope },
				bubbles: true,
			}),
		);
	}

	#render() {
		if (!this.#built) return;
		const c = this.#review;
		const cancel = Object.assign(
			el("button", {}, c.results ? "Done" : "Cancel"),
			{
				onclick: () => this.#emit("fox-close-done"),
			},
		);
		const title = el(
			"h2",
			{},
			c.scope ? "Close this manager and its workers" : "Close all",
		);
		if (c.results) {
			this.replaceChildren(
				title,
				el("ul", {}, ...c.results.map((r) => el("li", {}, r))),
				cancel,
			);
			return;
		}
		if (!c.items) {
			this.replaceChildren(title, el("p.sub", {}, "Loading…"), cancel);
			return;
		}
		const n = c.items.filter(closable).length;
		const go = Object.assign(el("button.primary", {}, `Close ${n}`), {
			onclick: () => this.#emit("fox-close-confirm"),
		});
		go.disabled = c.busy || n === 0;
		// Closing (FOX-84): busy until every close is answered.
		if (c.busy) go.setAttribute("aria-busy", "true");
		this.replaceChildren(
			title,
			c.items.length
				? el("ul", {}, ...c.items.map((i) => row(i)))
				: el("p.sub", {}, "No sessions to close."),
			el(
				"p.sub",
				{},
				"Only ends claude. A worktree is deleted only when it is clean and merged into its base; uncommitted or unmerged work keeps the worktree. Running sessions are skipped.",
			),
			el("div.actions", {}, go, cancel),
		);
	}
}

function row(i: InspectItem): HTMLElement {
	const wt = i.worktree;
	const notes: string[] = [stateLabel(i.state)];
	let warn = !closable(i);
	if (wt && !wt.removed) {
		notes.push(wt.branch);
		if (wt.missing) notes.push("the worktree directory is gone");
		if (wt.dirty.length) {
			notes.push(plural(wt.dirty.length, "uncommitted file"));
			warn = true;
		}
		if (wt.ahead) {
			notes.push(`${plural(wt.ahead, "commit")} not merged into ${wt.base}`);
			warn = true;
		}
	}
	return el(
		`li${warn ? ".warn" : ""}`,
		{ "data-session": i.sessionId },
		el(
			"strong",
			{},
			`${roleMark(i, Boolean(i.parent))}${i.title || i.sessionId.slice(0, 8)}`,
		),
		el("div.sub", {}, notes.join(" · ")),
		wt?.dirty.length
			? el("pre.dirty", {}, wt.dirty.slice(0, 8).join("\n"))
			: "",
	);
}

customElements.define("fox-close-review", FoxCloseReview);

declare global {
	interface HTMLElementTagNameMap {
		"fox-close-review": FoxCloseReview;
	}
	interface HTMLElementEventMap {
		"fox-close-confirm": CustomEvent<CloseScope>;
		"fox-close-done": CustomEvent<CloseScope>;
	}
}
