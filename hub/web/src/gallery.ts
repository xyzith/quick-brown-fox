import {
	type CommandBodies,
	type GalleryCharacter,
	type GalleryItem,
	ReadCutOff,
	type RepoFile,
	type RepoFilePart,
	type RepoGallery,
} from "../../../shared/src/index.ts";
import { imageSrc, type MovingImage } from "./animation.ts";
import { copyCodeOnClick } from "./code-copy.ts";
import type { BrowserConn } from "./conn.ts";
import { el, showText } from "./dom.ts";
import { renderMarkdown } from "./markdown.ts";
import { READ_TIMEOUT_MS, runnerFor } from "./repos.ts";
import { cutSheet } from "./sheet.ts";
import type { ToastFeed } from "./toast-feed.ts";

/** A file that is read into `into`, once its turn comes. */
interface Slot {
	path: string;
	into: HTMLElement;
	/** What the file shows as. */
	view: (file: RepoFile) => Node[] | Promise<Node[]>;
}

/**
 * <fox-gallery>: the characters and the art of a repo's page (FOX-354), read
 * only: a card for everyone under lore/characters/ or art/characters/, what
 * the repo has of the one clicked, and the pictures and animations of
 * art/gallery.json that belong to nobody. A runner reads them from the pushed
 * base branch each time; the hub keeps nothing. The host sets `toasts` and
 * calls `show(conn, repo)` whenever the page is opened.
 */
export class FoxGallery extends HTMLElement {
	toasts?: ToastFeed;
	#built = false;
	#conn?: BrowserConn;
	#repo = "";
	#commit = "";
	/** Ends the reads of the page shown before; `#opened` those of the open character. */
	#shown = new AbortController();
	#opened = new AbortController();
	/** The toast has this section's error: only that one is taken down. */
	#failed = false;
	readonly #status = el("p.sub", { role: "status" });
	/** Its own line: the reads that follow it write in `#status`. */
	readonly #empty = el("p.sub", { hidden: true });
	readonly #problems = el("ul.gallery-problems.sub.bad");
	readonly #cards = el("ul.gallery-cards");
	readonly #open = el("section.character", { hidden: true });
	readonly #otherTitle = el("h3", {}, "Other art");
	readonly #other = el("div.gallery-figures");

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.classList.add("runner-card", "gallery");
		if (this.toasts) copyCodeOnClick(this.#open, this.toasts);
		this.replaceChildren(
			el("h3", {}, "Characters"),
			el(
				"p.sub",
				{},
				"The characters under lore/characters/ and art/characters/ and the art listed in art/gallery.json, from the repo's pushed main branch. Read only.",
			),
			this.#status,
			this.#empty,
			this.#problems,
			this.#cards,
			this.#open,
			this.#otherTitle,
			this.#other,
		);
	}

	disconnectedCallback() {
		this.#stop();
	}

	/** Reads `repo`'s characters and art anew; no character is open. */
	show(conn: BrowserConn, repo: string) {
		this.#stop();
		this.#conn = conn;
		this.#repo = repo;
		void this.#load(this.#shown.signal);
	}

	/** Drops the reads under way and what they filled. */
	#stop() {
		this.#shown.abort();
		this.#opened.abort();
		this.#shown = new AbortController();
		showText(this.#empty, "");
		this.#problems.replaceChildren();
		this.#cards.replaceChildren();
		this.#other.replaceChildren();
		this.#open.replaceChildren();
		this.#open.hidden = true;
		this.#otherTitle.hidden = true;
	}

	async #load(signal: AbortSignal) {
		try {
			const gallery = await this.#read<RepoGallery, "repo.gallery">(
				"repo.gallery",
				{ repo: this.#repo },
				signal,
			);
			if (this.#failed) this.toasts?.error("");
			this.#failed = false;
			this.#render(gallery, signal);
		} catch (e) {
			if (signal.aborted) return;
			showText(this.#status, "The characters and art could not be read.");
			this.toasts?.error((e as Error).message);
			this.#failed = true;
		}
	}

	#render(
		{ commit, characters, items, problems }: RepoGallery,
		signal: AbortSignal,
	) {
		this.#commit = commit;
		showText(this.#status, "");
		showText(this.#empty, emptyText(characters.length, items.length));
		this.#problems.replaceChildren(
			...problems.map((p) => el("li", {}, `art/gallery.json: ${p}`)),
		);
		const pictures: Slot[] = [];
		this.#cards.replaceChildren(
			...characters.map((c) => {
				const picture = el("span.gallery-picture");
				const card = el(
					"button.row.gallery-card",
					{ type: "button" },
					picture,
					el("span", {}, c.name),
				);
				card.onclick = () =>
					this.#openCharacter(
						c,
						card,
						items.filter((i) => i.character === c.id),
					);
				if (c.picture)
					pictures.push({
						path: c.picture,
						into: picture,
						view: (f) => [still(f, "")],
					});
				return el("li", {}, card);
			}),
		);
		void this.#fill(pictures, signal);
		const others = items.filter((i) => i.character === undefined);
		this.#otherTitle.hidden = !others.length;
		void this.#fill(figures(this.#other, others), signal);
	}

	#openCharacter(
		{ name, lore, setting, picture }: GalleryCharacter,
		card: HTMLButtonElement,
		items: GalleryItem[],
	) {
		for (const other of this.#cards.querySelectorAll("button")) {
			other.classList.toggle("active", other === card);
			other.ariaCurrent = other === card ? "true" : null;
		}
		this.#opened.abort();
		this.#opened = new AbortController();
		const grid = el("div.gallery-figures");
		const texts = [lore, setting].filter((path) => path !== undefined);
		const slots = texts.map(
			(path): Slot => ({
				path,
				into: el("div.md"),
				view: (f) => renderMarkdown("text" in f ? f.text : ""),
			}),
		);
		this.#open.ariaLabel = name;
		this.#open.hidden = false;
		this.#open.replaceChildren(grid, ...slots.map((s) => s.into));
		void this.#fill(
			[
				...slots,
				...figures(grid, [
					...(picture ? [{ title: "Reference picture", path: picture }] : []),
					...items,
				]),
			],
			this.#opened.signal,
		);
	}

	/** Reads one file at a time; one that fails says so in its place and holds up none of the others. */
	async #fill(slots: Slot[], signal: AbortSignal) {
		for (const { path, into, view } of slots) {
			try {
				into.replaceChildren(
					...(await view(await this.#readFile(path, signal))),
				);
			} catch (e) {
				if (signal.aborted) return;
				into.replaceChildren(
					el("p.sub.bad", {}, `${path}: ${(e as Error).message}`),
				);
			}
		}
	}

	/** In pieces: a sheet or a motion may be too big for one answer. */
	async #readFile(path: string, signal: AbortSignal): Promise<RepoFile> {
		let json = "";
		for (let part = 0, pieces = 1; part < pieces; part++) {
			const answer = await this.#read<RepoFilePart, "repo.read">(
				"repo.read",
				{ repo: this.#repo, path, commit: this.#commit, part },
				signal,
			);
			json += answer.piece;
			pieces = answer.pieces;
		}
		return JSON.parse(json) as RepoFile;
	}

	/**
	 * Asks the first runner that can answer; with none online, says so and
	 * asks once one is. Throws once `signal` is aborted.
	 */
	async #read<T, K extends "repo.gallery" | "repo.read">(
		type: K,
		body: CommandBodies[K],
		signal: AbortSignal,
	): Promise<T> {
		const conn = this.#conn as BrowserConn;
		for (;;) {
			signal.throwIfAborted();
			const runner = runnerFor(conn, this.#repo);
			if (!runner) {
				showText(
					this.#status,
					"No runner that handles this repo is connected, so its characters and art cannot be read now.",
				);
				await new Promise<void>((go) => {
					const off = conn.onStatus(() => {
						off();
						go();
					});
				});
				continue;
			}
			showText(this.#status, type === "repo.gallery" ? "Loading…" : "");
			try {
				const answer = await conn.read<T, K>(
					type,
					body,
					runner,
					READ_TIMEOUT_MS,
				);
				signal.throwIfAborted();
				return answer;
			} catch (e) {
				// That runner went away: another one, or the wait for one.
				if (!(e instanceof ReadCutOff)) throw e;
			}
		}
	}
}

function emptyText(characters: number, items: number): string {
	if (characters) return "";
	const none =
		"this repo has none under lore/characters/ or art/characters/ on its main branch";
	return items
		? `No characters: ${none}.`
		: `No characters or art yet: ${none}, and no pictures or animations listed in art/gallery.json.`;
}

/** Puts a figure for each item in `grid`; the slots to fill them. */
function figures(grid: HTMLElement, items: GalleryItem[]): Slot[] {
	return items.map((item) => {
		const into = el("div.gallery-view", {}, el("p.sub", {}, "Loading…"));
		grid.append(el("figure", {}, into, el("figcaption", {}, item.title)));
		return { path: item.path, into, view: (f) => itemView(item, f) };
	});
}

async function itemView(
	{ title, frame }: GalleryItem,
	file: RepoFile,
): Promise<Node[]> {
	if ("motion" in file) return [moving(file, title)];
	if (frame && "image" in file)
		return [moving(await cutSheet(imageSrc(file.image), frame), title)];
	return [still(file, title)];
}

const moving = (image: MovingImage, alt: string) =>
	Object.assign(el("fox-animation"), { image, alt, controls: true });

function still(file: RepoFile, alt: string) {
	if (!("image" in file)) throw new Error("not a picture");
	return el("img", { src: imageSrc(file.image), alt });
}

customElements.define("fox-gallery", FoxGallery);

declare global {
	interface HTMLElementTagNameMap {
		"fox-gallery": FoxGallery;
	}
}
