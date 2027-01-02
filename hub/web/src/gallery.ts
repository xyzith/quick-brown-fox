import {
	type CommandBodies,
	type GalleryCharacter,
	type GalleryDoc,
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
import { type RepoSection, repoHref } from "./router.ts";
import { cutSheet } from "./sheet.ts";
import type { ToastFeed } from "./toast-feed.ts";

/** A file that is read into `into`, once its turn comes. */
interface Slot {
	path: string;
	into: HTMLElement;
	/** What the file shows as. */
	view: (file: RepoFile) => Node[] | Promise<Node[]>;
}

/** What a page shows, and the places in it its files are read into. */
interface View {
	nodes: Node[];
	slots: Slot[];
}

const PAGE: Record<
	RepoSection,
	{ title: string; intro: string; all: string; empty: string }
> = {
	docs: {
		title: "Documents",
		intro:
			"The .md files under lore/ and those listed in art/gallery.json, from the repo's pushed main branch. Read only.",
		all: "All documents",
		empty:
			"No documents yet: this repo has no .md files under lore/ on its main branch and lists none in art/gallery.json.",
	},
	characters: {
		title: "Characters",
		intro:
			"The characters under lore/characters/ and art/characters/, from the repo's pushed main branch. Read only.",
		all: "All characters",
		empty:
			"No characters yet: this repo has none under lore/characters/ or art/characters/ on its main branch.",
	},
	art: {
		title: "Art",
		intro:
			"The pictures and animations in art/gallery.json that belong to no character, from the repo's pushed main branch. Read only.",
		all: "",
		empty:
			"No other art yet: art/gallery.json on this repo's main branch lists no pictures or animations without a character.",
	},
};

/**
 * <fox-gallery>: a repo's documents, characters or art, or one document or
 * character (FOX-354), read only. The host sets `toasts` and calls `show` for
 * each route and `close` when none of them is shown.
 */
export class FoxGallery extends HTMLElement {
	toasts?: ToastFeed;
	#built = false;
	#conn?: BrowserConn;
	#repo = "";
	/** The last list read; an item opened from it shows without reading it again. */
	#gallery?: RepoGallery;
	/** Ends the reads of the page shown before. */
	#shown = new AbortController();
	/** The toast has this section's error: only that one is taken down. */
	#failed = false;
	readonly #title = el("h3");
	readonly #intro = el("p.sub");
	readonly #all = el("a");
	readonly #status = el("p.sub", { role: "status" });
	readonly #body = el("div.gallery-body");

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.classList.add("runner-card", "gallery");
		if (this.toasts) copyCodeOnClick(this.#body, this.toasts);
		this.replaceChildren(
			this.#all,
			this.#title,
			this.#intro,
			this.#status,
			this.#body,
		);
	}

	disconnectedCallback() {
		this.close();
	}

	/** Shows `section` of `repo`, or its `item`: a document's path or a character's id. */
	show(conn: BrowserConn, repo: string, section: RepoSection, item?: string) {
		this.#stop();
		if (!item || repo !== this.#repo) this.#gallery = undefined;
		this.#conn = conn;
		this.#repo = repo;
		const { title, intro, all } = PAGE[section];
		showText(this.#title, item ? "" : title);
		showText(this.#intro, item ? "" : intro);
		this.#all.hidden = !item;
		this.#all.textContent = all;
		this.#all.href = repoHref(repo, section);
		void this.#load(section, item, this.#shown.signal);
	}

	/** Drops the reads under way and what they filled. */
	close() {
		this.#stop();
		this.#gallery = undefined;
	}

	#stop() {
		this.#shown.abort();
		this.#shown = new AbortController();
		showText(this.#status, "");
		this.#body.replaceChildren();
	}

	async #load(
		section: RepoSection,
		item: string | undefined,
		signal: AbortSignal,
	) {
		try {
			this.#gallery ??= await this.#read<RepoGallery, "repo.gallery">(
				"repo.gallery",
				{ repo: this.#repo },
				signal,
			);
			if (this.#failed) this.toasts?.error("");
			this.#failed = false;
			showText(this.#status, "");
			if (item === undefined) this.#showList(section, this.#gallery, signal);
			else if (section === "docs") this.#showDoc(item, this.#gallery, signal);
			else this.#showCharacter(item, this.#gallery, signal);
		} catch (e) {
			if (signal.aborted) return;
			showText(this.#status, "This page could not be read.");
			this.toasts?.error((e as Error).message);
			this.#failed = true;
		}
	}

	#showList(section: RepoSection, gallery: RepoGallery, signal: AbortSignal) {
		const { nodes, slots } = {
			docs: () => this.#docs(gallery.docs),
			characters: () => this.#cards(gallery.characters),
			art: () => figures(gallery.items.filter((i) => !i.character)),
		}[section]();
		this.#body.replaceChildren(
			...(gallery.problems.length
				? [
						el(
							"ul.gallery-problems.sub.bad",
							{},
							...gallery.problems.map((p) =>
								el("li", {}, `art/gallery.json: ${p}`),
							),
						),
					]
				: []),
			...(nodes.length ? nodes : [el("p.sub", {}, PAGE[section].empty)]),
		);
		void this.#fill(slots, signal);
	}

	#docs(docs: GalleryDoc[]): View {
		const groups = Map.groupBy(docs, (d) => d.group);
		const ungrouped = groups.get(undefined);
		groups.delete(undefined);
		const list = (of: GalleryDoc[]) =>
			el(
				"ul.repo-docs",
				{},
				...of.map(({ title, path }) =>
					el(
						"li",
						{},
						el(
							"a.row-link",
							{ href: repoHref(this.#repo, "docs", path) },
							el("span", {}, title),
							el("span.sub", {}, path),
						),
					),
				),
			);
		const nodes = [...groups].flatMap(([group, of]) => [
			el("h4", {}, group),
			list(of),
		]);
		if (ungrouped && nodes.length) nodes.push(el("h4", {}, "Other documents"));
		if (ungrouped) nodes.push(list(ungrouped));
		return { nodes, slots: [] };
	}

	#cards(characters: GalleryCharacter[]): View {
		if (!characters.length) return { nodes: [], slots: [] };
		const slots: Slot[] = [];
		const cards = characters.map(({ id, name, picture }) => {
			const into = el("span.gallery-picture");
			if (picture)
				slots.push({ path: picture, into, view: (f) => [still(f, "")] });
			return el(
				"li",
				{},
				el(
					"a.row-link.gallery-card",
					{ href: repoHref(this.#repo, "characters", id) },
					into,
					el("span", {}, name),
				),
			);
		});
		return { nodes: [el("ul.gallery-cards", {}, ...cards)], slots };
	}

	#showDoc(
		path: string,
		{ docs, characters }: RepoGallery,
		signal: AbortSignal,
	) {
		const doc = docs.find((d) => d.path === path);
		if (!doc)
			return this.#notFound(
				`Document not found: ${path} is neither under lore/ nor listed in art/gallery.json on the repo's main branch.`,
			);
		showText(this.#intro, `${doc.title} · ${path}`);
		const text = textSlot(path);
		const slots = [text];
		const picture = characters.find((c) => c.lore === path)?.picture;
		if (picture)
			slots.push({
				path: picture,
				into: el("div.doc-picture"),
				view: (f) => [still(f, "Reference picture")],
			});
		this.#body.replaceChildren(...slots.map((s) => s.into).reverse());
		void this.#fill(slots, signal);
	}

	#showCharacter(
		id: string,
		{ characters, items }: RepoGallery,
		signal: AbortSignal,
	) {
		const character = characters.find((c) => c.id === id);
		if (!character)
			return this.#notFound(
				`Character not found: ${id} is neither in lore/characters/ nor in art/characters/ on the repo's main branch.`,
			);
		const { name, lore, setting, picture } = character;
		showText(this.#title, name);
		const texts = [lore, setting].filter((p) => p !== undefined).map(textSlot);
		const { nodes, slots } = figures([
			...(picture ? [{ title: "Reference picture", path: picture }] : []),
			...items.filter((i) => i.character === id),
		]);
		this.#body.replaceChildren(...nodes, ...texts.map((s) => s.into));
		void this.#fill([...texts, ...slots], signal);
	}

	#notFound(why: string) {
		this.#body.replaceChildren(el("p.bad", {}, why));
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
				{ repo: this.#repo, path, commit: this.#gallery?.commit, part },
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
					"No runner that handles this repo is connected, so this page cannot be read now.",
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

const textSlot = (path: string): Slot => ({
	path,
	into: el("div.md", {}, el("p.sub", {}, "Loading…")),
	view: (f) => renderMarkdown("text" in f ? f.text : ""),
});

function figures(items: GalleryItem[]): View {
	if (!items.length) return { nodes: [], slots: [] };
	const slots = items.map(
		(item): Slot => ({
			path: item.path,
			into: el("div.gallery-view", {}, el("p.sub", {}, "Loading…")),
			view: (f) => itemView(item, f),
		}),
	);
	const grid = el(
		"div.gallery-figures",
		{},
		...slots.map(({ into }, i) =>
			el("figure", {}, into, el("figcaption", {}, items[i].title)),
		),
	);
	return { nodes: [grid], slots };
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
