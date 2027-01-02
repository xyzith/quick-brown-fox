import type {
	GalleryCharacter,
	GalleryDoc,
	GalleryItem,
	RepoFile,
	RepoGallery,
} from "../../../shared/src/index.ts";
import { copyCodeOnClick } from "./code-copy.ts";
import type { BrowserConn } from "./conn.ts";
import { el, showText } from "./dom.ts";
import type { KeywordStore } from "./keyword-store.ts";
import { GLOSSARY } from "./keywords.ts";
import { renderBlocks } from "./markdown.ts";
import { itemView, still } from "./repo-picture.ts";
import { RepoReader } from "./repo-reader.ts";
import { type RepoSection, repoHref } from "./router.ts";
import { termsOf } from "./term-list.ts";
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
 * character (FOX-354), read only. The host sets `toasts` and `keywords` and calls `show` for
 * each route and `close` when none of them is shown.
 */
export class FoxGallery extends HTMLElement {
	toasts?: ToastFeed;
	keywords?: KeywordStore;
	#built = false;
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
		this.#repo = repo;
		const { title, intro, all } = PAGE[section];
		showText(this.#title, item ? "" : title);
		showText(this.#intro, item ? "" : intro);
		this.#all.hidden = !item;
		this.#all.textContent = all;
		this.#all.href = repoHref(repo, section);
		const { signal } = this.#shown;
		const reader = new RepoReader(conn, repo, {
			signal,
			onwait: (waiting) =>
				showText(
					this.#status,
					waiting
						? "No runner that handles this repo is connected, so this page cannot be read now."
						: this.#gallery
							? ""
							: "Loading…",
				),
		});
		void this.#load(section, item, reader, signal);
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
		reader: RepoReader,
		signal: AbortSignal,
	) {
		try {
			this.#gallery ??= await reader.gallery();
			if (this.#failed) this.toasts?.error("");
			this.#failed = false;
			showText(this.#status, "");
			const slots =
				item === undefined
					? this.#showList(section, this.#gallery)
					: section === "docs"
						? this.#showDoc(item, this.#gallery)
						: this.#showCharacter(item, this.#gallery);
			void this.#fill(slots, reader, signal);
		} catch (e) {
			if (signal.aborted) return;
			showText(this.#status, "This page could not be read.");
			this.toasts?.error((e as Error).message);
			this.#failed = true;
		}
	}

	#showList(section: RepoSection, gallery: RepoGallery): Slot[] {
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
		return slots;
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

	#showDoc(path: string, { docs, characters }: RepoGallery): Slot[] {
		const doc = docs.find((d) => d.path === path);
		if (!doc)
			return this.#notFound(
				`Document not found: ${path} is neither under lore/ nor listed in art/gallery.json on the repo's main branch.`,
			);
		showText(this.#intro, `${doc.title} · ${path}`);
		const text = this.#text(path);
		const slots = [text];
		const picture = characters.find((c) => c.lore === path)?.picture;
		if (picture)
			slots.push({
				path: picture,
				into: el("div.doc-picture"),
				view: (f) => [still(f, "Reference picture")],
			});
		this.#body.replaceChildren(...slots.map((s) => s.into).reverse());
		return slots;
	}

	#showCharacter(id: string, { characters, items }: RepoGallery): Slot[] {
		const character = characters.find((c) => c.id === id);
		if (!character)
			return this.#notFound(
				`Character not found: ${id} is neither in lore/characters/ nor in art/characters/ on the repo's main branch.`,
			);
		const { name, lore, setting, picture } = character;
		showText(this.#title, name);
		const texts = [lore, setting]
			.filter((p) => p !== undefined)
			.map((p) => this.#text(p));
		const { nodes, slots } = figures([
			...(picture ? [{ title: "Reference picture", path: picture }] : []),
			...items.filter((i) => i.character === id),
		]);
		this.#body.replaceChildren(...nodes, ...texts.map((s) => s.into));
		return [...texts, ...slots];
	}

	#text(path: string): Slot {
		return {
			path,
			into: el("div.md", {}, el("p.sub", {}, "Loading…")),
			view: (f) => {
				const { blocks, nodes } = renderBlocks("text" in f ? f.text : "");
				const isTerms = (i: number) =>
					path === GLOSSARY && !!blocks[i] && termsOf(blocks[i]).length > 0;
				void this.keywords?.mark(
					nodes.filter((_, i) => !isTerms(i)),
					this.#repo,
				);
				return nodes;
			},
		};
	}

	#notFound(why: string): Slot[] {
		this.#body.replaceChildren(el("p.bad", {}, why));
		return [];
	}

	/** Reads one file at a time; one that fails says so in its place and holds up none of the others. */
	async #fill(slots: Slot[], reader: RepoReader, signal: AbortSignal) {
		for (const { path, into, view } of slots) {
			try {
				into.replaceChildren(
					...(await view(await reader.file(path, this.#gallery?.commit))),
				);
			} catch (e) {
				if (signal.aborted) return;
				into.replaceChildren(
					el("p.sub.bad", {}, `${path}: ${(e as Error).message}`),
				);
			}
		}
	}
}

function figures(items: GalleryItem[]): View {
	if (!items.length) return { nodes: [], slots: [] };
	const slots = items.map(
		(item): Slot => ({
			path: item.path,
			into: el("div.gallery-view", {}, el("p.sub", {}, "Loading…")),
			view: async (f) => [await itemView(item, f, true)],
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

customElements.define("fox-gallery", FoxGallery);

declare global {
	interface HTMLElementTagNameMap {
		"fox-gallery": FoxGallery;
	}
}
