import { CELL_MAX_MS, type GalleryDoc, type GalleryItem } from "@fox/shared";

type Fields = Record<string, unknown>;

const isFields = (v: unknown): v is Fields =>
	typeof v === "object" && v !== null && !Array.isArray(v);

const isWhole = (v: unknown, max: number): v is number =>
	Number.isInteger(v) && Number(v) >= 1 && Number(v) <= max;

const MAX_FRAME_WIDTH = 16_384;

/** The paths of the commit's regular files. */
type RepoPaths = Pick<ReadonlySet<string>, "has">;

export interface GalleryList {
	items: GalleryItem[];
	docs: GalleryDoc[];
	problems: string[];
}

/** The first field of `o` that is not `known`: a misspelt one would silently do nothing. */
const unknownField = (o: Fields, known: string[]) =>
	Object.keys(o).find((k) => !known.includes(k));

/** What every entry has; throws what is wrong with it. */
function entryOf(v: unknown, optional: string[]) {
	if (!isFields(v)) throw new Error("must be an object");
	const { title, path, ...rest } = v;
	if (typeof title !== "string" || !title.trim())
		throw new Error("needs a title");
	if (typeof path !== "string" || !path) throw new Error("needs a path");
	const extra = unknownField(rest, optional);
	if (extra !== undefined) throw new Error(`has an unknown field "${extra}"`);
	return { title, path, rest };
}

function docOf(v: unknown, files: RepoPaths): GalleryDoc {
	const {
		title,
		path,
		rest: { group },
	} = entryOf(v, ["group"]);
	if (!path.endsWith(".md"))
		throw new Error(`names ${path}, which is not a .md file`);
	if (!files.has(path))
		throw new Error(`names ${path}, which is not a file on the main branch`);
	if (group === undefined) return { title, path };
	if (typeof group !== "string" || !group.trim())
		throw new Error("has a group that is not a name");
	return { title, path, group };
}

function itemOf(v: unknown, characters: ReadonlySet<string>): GalleryItem {
	const {
		title,
		path,
		rest: { character, frame, keyword },
	} = entryOf(v, ["character", "frame", "keyword"]);
	const item: GalleryItem = { title, path };
	if (character !== undefined) {
		if (typeof character !== "string" || !characters.has(character))
			throw new Error(
				`names the character ${JSON.stringify(character)}, who is neither in lore/characters/ nor in art/characters/`,
			);
		item.character = character;
	}
	if (frame !== undefined) item.frame = frameOf(frame, path);
	if (keyword !== undefined) {
		if (typeof keyword !== "string" || !keyword.trim())
			throw new Error("has a keyword that is not a name");
		item.keyword = keyword.trim();
	}
	return item;
}

function frameOf(v: unknown, path: string): GalleryItem["frame"] {
	if (path.endsWith(".json"))
		throw new Error("has a frame, which is only for a picture");
	const fields = isFields(v) ? v : {};
	const extra = unknownField(fields, ["width", "ms"]);
	if (extra !== undefined)
		throw new Error(`has an unknown field "${extra}" in its frame`);
	const { width, ms } = fields;
	if (!isWhole(width, MAX_FRAME_WIDTH))
		throw new Error(
			`needs frame.width, a whole number of pixels from 1 to ${MAX_FRAME_WIDTH}`,
		);
	const times: unknown[] = Array.isArray(ms) ? ms : [ms];
	if (!times.length || !times.every((t) => isWhole(t, CELL_MAX_MS)))
		throw new Error(
			`needs frame.ms, a whole number of milliseconds from 1 to ${CELL_MAX_MS}, or a list with one for each frame`,
		);
	return { width, ms: ms as number | number[] };
}

/** The entries of `list` that are right; the others are named in `problems`. */
function entriesOf<T>(
	what: string,
	list: unknown[],
	entry: (v: unknown) => T,
	problems: string[],
): T[] {
	return list.flatMap((v, i) => {
		try {
			return [entry(v)];
		} catch (e) {
			const title = isFields(v) && typeof v.title === "string" && v.title;
			problems.push(
				`${what} ${i + 1}${title ? ` (${title})` : ""} ${(e as Error).message}`,
			);
			return [];
		}
	});
}

/** What a repo's art/gallery.json lists; an entry with a problem is left out and the others stay. */
export function parseGallery(
	text: string,
	characters: ReadonlySet<string>,
	files: RepoPaths,
): GalleryList {
	const nothing = (problem: string) => ({
		items: [],
		docs: [],
		problems: [problem],
	});
	let list: unknown;
	try {
		list = JSON.parse(text);
	} catch (e) {
		return nothing(`is not JSON: ${(e as Error).message}`);
	}
	const fields = isFields(list) ? list : {};
	const { items = [], docs = [], ...rest } = fields;
	if (
		!("items" in fields || "docs" in fields) ||
		!Array.isArray(items) ||
		!Array.isArray(docs)
	)
		return nothing(
			'must be an object with a list "items", a list "docs" or both',
		);
	const problems: string[] = [];
	const extra = unknownField(rest, []);
	if (extra !== undefined) problems.push(`has an unknown field "${extra}"`);
	const seen = new Set<string>();
	return {
		items: entriesOf("item", items, (v) => itemOf(v, characters), problems),
		docs: entriesOf(
			"doc",
			docs,
			(v) => {
				const doc = docOf(v, files);
				if (seen.has(doc.path))
					throw new Error(`names ${doc.path}, which is listed already`);
				seen.add(doc.path);
				return doc;
			},
			problems,
		),
		problems,
	};
}
