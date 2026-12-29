import {
	type CommandBodies,
	ReadCutOff,
	type RepoFile,
	type RepoLoreFiles,
} from "../../../shared/src/index.ts";
import { imageSrc } from "./animation.ts";
import { copyCodeOnClick } from "./code-copy.ts";
import type { BrowserConn } from "./conn.ts";
import { busyUntil, el, showText } from "./dom.ts";
import { renderMarkdown } from "./markdown.ts";
import { runnerFor } from "./repos.ts";
import type { ToastFeed } from "./toast-feed.ts";

/** Its first read may clone the repo on the runner. */
const READ_TIMEOUT_MS = 180_000;

/**
 * <fox-lore>: the Lore section of a repo's page (FOX-305), read only: the
 * .md files under the repo's lore/, and the one clicked as rendered
 * markdown, a character's under its reference picture. A runner reads them
 * from the pushed base branch each time; the hub keeps nothing. The host
 * sets `toasts` and calls `show(conn, repo)` whenever the page is opened.
 */
export class FoxLore extends HTMLElement {
	toasts?: ToastFeed;
	#built = false;
	#conn?: BrowserConn;
	#repo = "";
	#offStatus?: () => void;
	/** Counts the reads: only the newest one's answer is shown. */
	#reads = 0;
	/** The toast has this section's error: only that one is taken down. */
	#failed = false;
	/** The read that waits for a runner to come online. */
	#waiting?: () => void;
	readonly #files = el("ul.lore-files");
	readonly #status = el("p.sub", { role: "status" });
	readonly #file = el("div.md");

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.classList.add("runner-card", "lore");
		if (this.toasts) copyCodeOnClick(this.#file, this.toasts);
		this.replaceChildren(
			el("h3", {}, "Lore"),
			el(
				"p.sub",
				{},
				"The repo's background knowledge: the .md files under lore/ on its pushed main branch. Read only.",
			),
			this.#files,
			this.#status,
			this.#file,
		);
	}

	disconnectedCallback() {
		this.#offStatus?.();
		this.#offStatus = undefined;
		this.#waiting = undefined;
		this.#reads++;
	}

	/** Reads `repo`'s list of files anew; none is open. */
	show(conn: BrowserConn, repo: string) {
		this.#conn = conn;
		this.#repo = repo;
		this.#offStatus ??= conn.onStatus(() => this.#waiting?.());
		this.#files.replaceChildren();
		this.#file.replaceChildren();
		void this.#read<RepoLoreFiles, "repo.lore">(
			"repo.lore",
			{ repo },
			({ files }) => {
				this.#files.replaceChildren(...files.map((f) => this.#entry(f)));
				if (!files.length)
					showText(
						this.#status,
						"No lore yet: this repo has no .md files under lore/ on its main branch.",
					);
			},
		);
	}

	#entry(path: string) {
		const b = el("button.row", { type: "button" }, path.slice("lore/".length));
		b.onclick = () => {
			for (const other of this.#files.querySelectorAll("button")) {
				other.classList.toggle("active", other === b);
				other.ariaCurrent = other === b ? "true" : null;
			}
			void busyUntil(b, this.#open(path));
		};
		return el("li", {}, b);
	}

	#open(path: string) {
		this.#file.replaceChildren();
		return this.#readFile(path, (f) => {
			if (!("text" in f)) return;
			this.#file.replaceChildren(...renderMarkdown(f.text));
			if (f.picture)
				return this.#readFile(f.picture, (p) => {
					if ("image" in p)
						this.#file.prepend(
							el("img.lore-picture", {
								src: imageSrc(p.image),
								alt: "Reference picture",
							}),
						);
				});
		});
	}

	#readFile(path: string, show: (f: RepoFile) => void | Promise<void>) {
		return this.#read<RepoFile, "repo.read">(
			"repo.read",
			{ repo: this.#repo, path },
			show,
		);
	}

	/**
	 * Asks the first runner that can answer; with none online, says so and
	 * asks once one is. An answer that comes after a newer read is dropped.
	 */
	async #read<T, K extends "repo.lore" | "repo.read">(
		type: K,
		body: CommandBodies[K],
		show: (answer: T) => void | Promise<void>,
	): Promise<void> {
		const n = ++this.#reads;
		const conn = this.#conn;
		if (!conn) return;
		const runner = runnerFor(conn, this.#repo);
		const again = () => this.#read<T, K>(type, body, show);
		this.#waiting = runner ? undefined : again;
		if (!runner)
			return showText(
				this.#status,
				"No runner that handles this repo is connected, so its lore cannot be read now.",
			);
		showText(this.#status, "Loading…");
		try {
			const answer = await conn.read<T, K>(type, body, runner, READ_TIMEOUT_MS);
			if (n !== this.#reads) return;
			showText(this.#status, "");
			if (this.#failed) this.toasts?.error("");
			this.#failed = false;
			await show(answer);
		} catch (e) {
			if (n !== this.#reads) return;
			// That runner went away: another one, or the wait for one.
			if (e instanceof ReadCutOff) return again();
			showText(this.#status, "The lore could not be read.");
			this.toasts?.error((e as Error).message);
			this.#failed = true;
		}
	}
}

customElements.define("fox-lore", FoxLore);

declare global {
	interface HTMLElementTagNameMap {
		"fox-lore": FoxLore;
	}
}
