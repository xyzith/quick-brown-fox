import { CELL_MAX_MS, type GalleryItem } from "@fox/shared";

type Fields = Record<string, unknown>;

const isFields = (v: unknown): v is Fields =>
	typeof v === "object" && v !== null && !Array.isArray(v);

const isWhole = (v: unknown, max: number): v is number =>
	Number.isInteger(v) && Number(v) >= 1 && Number(v) <= max;

const MAX_FRAME_WIDTH = 16_384;

/** The first field of `o` that is not `known`: a misspelt one would silently do nothing. */
const unknownField = (o: Fields, known: string[]) =>
	Object.keys(o).find((k) => !known.includes(k));

/** An entry of the list; throws what is wrong with it. */
function itemOf(v: unknown, characters: ReadonlySet<string>): GalleryItem {
	if (!isFields(v)) throw new Error("must be an object");
	const { title, path, character, frame } = v;
	if (typeof title !== "string" || !title.trim())
		throw new Error("needs a title");
	if (typeof path !== "string" || !path) throw new Error("needs a path");
	const extra = unknownField(v, ["title", "path", "character", "frame"]);
	if (extra !== undefined) throw new Error(`has an unknown field "${extra}"`);
	const item: GalleryItem = { title, path };
	if (character !== undefined) {
		if (typeof character !== "string" || !characters.has(character))
			throw new Error(
				`names the character ${JSON.stringify(character)}, who is neither in lore/characters/ nor in art/characters/`,
			);
		item.character = character;
	}
	if (frame !== undefined) item.frame = frameOf(frame, path);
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

/**
 * What a repo's art/gallery.json lists. What is wrong with it is told in
 * `problems`; an entry that has a problem is left out and the others stay.
 */
export function parseGallery(
	text: string,
	characters: ReadonlySet<string>,
): { items: GalleryItem[]; problems: string[] } {
	let list: unknown;
	try {
		list = JSON.parse(text);
	} catch (e) {
		return { items: [], problems: [`is not JSON: ${(e as Error).message}`] };
	}
	if (!isFields(list) || !Array.isArray(list.items))
		return { items: [], problems: ['must be an object with a list "items"'] };
	const items: GalleryItem[] = [];
	const problems: string[] = [];
	const extra = unknownField(list, ["items"]);
	if (extra !== undefined) problems.push(`has an unknown field "${extra}"`);
	for (const [i, v] of list.items.entries())
		try {
			items.push(itemOf(v, characters));
		} catch (e) {
			const title = isFields(v) && typeof v.title === "string" && v.title;
			problems.push(
				`item ${i + 1}${title ? ` (${title})` : ""} ${(e as Error).message}`,
			);
		}
	return { items, problems };
}
