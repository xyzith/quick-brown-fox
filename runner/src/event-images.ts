/**
 * FOX-15: a claude stdout line too big for the per-line cap because of
 * images (the replay of a message with a screenshot, a Read of a picture)
 * still goes to the page, with as many of its images as fit MAX_EVENT; the
 * rest become `{type: "image", omitted: true}` blocks (the page says
 * 圖片已省略). A Read result's second copy of the data
 * (`tool_use_result.file.base64`) is dropped: the page never shows it.
 */
import { MAX_EVENT } from "@fox/shared";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj =>
	typeof v === "object" && v !== null && !Array.isArray(v);

interface Found {
	parent: unknown[];
	index: number;
	block: Obj;
	/** What its data adds to the JSON. */
	size: number;
}

/** Every base64 image block in `v`, where it sits. */
function findImages(v: unknown, out: Found[] = []): Found[] {
	if (Array.isArray(v)) {
		v.forEach((x, index) => {
			const src = isObj(x) && x.type === "image" ? x.source : undefined;
			if (isObj(src) && src.type === "base64" && typeof src.data === "string")
				out.push({
					parent: v,
					index,
					block: x as Obj,
					// base64 needs no escaping: its length is what it adds.
					size: src.data.length,
				});
			else findImages(x, out);
		});
	} else if (isObj(v)) for (const x of Object.values(v)) findImages(x, out);
	return out;
}

function marker(f: Found): Obj {
	const type = (f.block.source as Obj).media_type;
	return {
		type: "image",
		omitted: true,
		...(typeof type === "string" && { media_type: type }),
	};
}

/** Put markers where these blocks were. */
function stub(found: Found[]): Found[] {
	for (const f of found) f.parent[f.index] = marker(f);
	return found;
}

const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));

/**
 * `event` (parsed from an oversized line) cut down to fit: its non-image
 * part within `maxLine`, the whole within `maxEvent`. undefined: it does not
 * fit even without images.
 */
export function fitImages(
	event: unknown,
	maxLine: number,
	maxEvent = MAX_EVENT,
): unknown | undefined {
	const tur = isObj(event) ? event.tool_use_result : undefined;
	if (isObj(tur)) {
		if (tur.type === "image" && isObj(tur.file)) delete tur.file.base64;
		// The page shows tool_use_result's images nowhere: they stay out.
		stub(findImages(tur));
	}
	const found = stub(findImages(event));
	let size = bytes(event);
	if (size > maxLine) return undefined;
	for (const f of found) {
		// The block in place of the marker: its data, and a little framing.
		const grow = f.size + 64;
		if (size + grow > maxEvent) continue;
		f.parent[f.index] = f.block;
		size += grow;
	}
	return event;
}
