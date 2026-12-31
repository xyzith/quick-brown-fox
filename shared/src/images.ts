import { CELL_MAX_MS, motionFilesProblem, parseMotion } from "./motion.ts";

/**
 * Images in the chat (FOX-15): the one list of media types and limits.
 * The page checks before it sends, the runner again before it writes the
 * message to claude (it never trusts the page's check).
 *
 * The cap is set by the frame, not by claude: a signed session.send must fit
 * MAX_FRAME (1,000,000 chars; a bigger frame is dropped and the send never
 * gets an ack), and claude's echo of the message must fit one chat event.
 * 512 KiB decoded is ~700,000 base64 chars, leaving room for the text.
 */

export const IMAGE_TYPES = [
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
] as const;
export type ImageType = (typeof IMAGE_TYPES)[number];

/** All images of one message together, or one still picture of a blocker, decoded. */
export const IMAGE_MAX_BYTES = 512 * 1024;
/**
 * The different pictures of one animation together, decoded (FOX-340). It goes
 * to the hub in parts, so no frame sets this cap.
 */
export const ANIMATION_MAX_BYTES = 3 * 1024 * 1024;
export const IMAGE_MAX_COUNT = 4;
/** Pictures on one blocker to pick from (FOX-176); each has a size cap to itself (FOX-312). */
export const BLOCKER_IMAGE_MAX_COUNT = 24;

/**
 * Claude scales a bigger image down to this long edge anyway (FOX-159), so
 * shrinking to it loses nothing claude would see.
 */
export const SHRINK_MAX_EDGE = 1568;
export const SHRINK_WEBP_QUALITY = 0.85;

/** One image of a session.send: standard base64, no `data:` prefix. */
export interface ImageAttachment {
	mediaType: string;
	data: string;
}

/** A picture the hub serves at an address of its own (FOX-340). */
export interface PictureLink {
	url: string;
}

/** One cell of a frame-by-frame animation, shown for `ms` milliseconds. */
export type AnimationCell<P = ImageAttachment> = P & { ms: number };

/** Cells in playing order; it plays in a loop (FOX-293). */
export interface Animation<P = ImageAttachment> {
	cells: AnimationCell<P>[];
}

/** A motion's JSON (`parseMotion`) and the piece pictures it names, by name. */
export interface MotionImage<P = ImageAttachment> {
	motion: P;
	pictures: Record<string, P>;
}

/** One picture of a blocker: an animation or a motion has one number, like a static one. */
export type BlockerImage<P = ImageAttachment> =
	| P
	| Animation<P>
	| MotionImage<P>;

const isAnimation = <P>(image: BlockerImage<P>): image is Animation<P> =>
	typeof image === "object" && image !== null && "cells" in image;

export const isMotion = <P>(image: BlockerImage<P>): image is MotionImage<P> =>
	typeof image === "object" && image !== null && "motion" in image;

/** The media type of a motion's JSON, which travels and is kept like its pictures. */
export const MOTION_TYPE = "application/json";

/** The same image with each of its pictures replaced by `f` of it. */
export function mapPictures<A, B>(
	image: BlockerImage<A>,
	f: (picture: A) => B,
): BlockerImage<B> {
	if (isMotion(image))
		return {
			motion: f(image.motion),
			pictures: Object.fromEntries(
				Object.entries(image.pictures).map(([name, p]) => [name, f(p)]),
			),
		};
	return isAnimation(image)
		? { cells: image.cells.map((c) => ({ ...f(c), ms: c.ms })) }
		: f(image);
}

/**
 * A blocker's image as the runner sends it (FOX-340): each different picture
 * once, an animation's cells by index into them. A motion is its JSON and then
 * the pictures `names` names, in that order.
 */
export interface PackedImage {
	pictures: ImageAttachment[];
	cells?: { picture: number; ms: number }[];
	names?: string[];
}

export function packImage(image: BlockerImage): PackedImage {
	if (isMotion(image))
		return {
			pictures: [image.motion, ...Object.values(image.pictures)],
			names: Object.keys(image.pictures),
		};
	if (!isAnimation(image)) return { pictures: [image] };
	// By type too: blockerImagesProblem checks only the pictures left here.
	const key = (c: ImageAttachment) => `${c.mediaType};${c.data}`;
	const distinct = new Map(
		image.cells.map((c) => [key(c), { mediaType: c.mediaType, data: c.data }]),
	);
	const order = [...distinct.keys()];
	return {
		pictures: [...distinct.values()],
		cells: image.cells.map((c) => ({
			picture: order.indexOf(key(c)),
			ms: c.ms,
		})),
	};
}

/** The image `packed` was made of; whoever got it still has to check it. */
export function unpackImage({
	pictures,
	cells,
	names,
}: PackedImage): BlockerImage {
	if (names)
		return {
			motion: pictures[0],
			pictures: Object.fromEntries(
				names.map((name, k) => [name, pictures[k + 1]]),
			),
		};
	return cells
		? { cells: cells.map(({ picture, ms }) => ({ ...pictures[picture], ms })) }
		: pictures[0];
}

/** Why these times make no animation, or undefined. */
export function cellTimesProblem(times: unknown[]): string | undefined {
	if (times.length < 2) return "An animation needs at least 2 cells";
	const bad = times.findIndex(
		(ms) => !Number.isInteger(ms) || Number(ms) < 1 || Number(ms) > CELL_MAX_MS,
	);
	return bad < 0
		? undefined
		: `A cell's time must be a whole number of ms from 1 to ${CELL_MAX_MS}, not ${times[bad]}`;
}

export function isImageType(v: unknown): v is ImageType {
	return (IMAGE_TYPES as readonly unknown[]).includes(v);
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
/** Standard, padded base64 (what FileReader and the CLI write). */
export function isBase64(s: string): boolean {
	return s.length % 4 === 0 && BASE64.test(s);
}

/** Decoded length of padded base64. */
export function decodedSize(b64: string): number {
	const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
	return (b64.length / 4) * 3 - pad;
}

/** The media type the bytes start like, if one of IMAGE_TYPES. */
export function sniffImage(head: Uint8Array): ImageType | undefined {
	const at = (i: number, ...bytes: number[]) =>
		bytes.every((b, k) => head[i + k] === b);
	const ascii = (i: number, s: string) =>
		at(i, ...[...s].map((c) => c.charCodeAt(0)));
	if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
	if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
	if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) return "image/gif";
	if (ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
	return undefined;
}

function headOf(b64: string): Uint8Array {
	const bin = atob(b64.slice(0, 16));
	return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

type ImagesOf = "message" | "ticket" | "blocker";

const kb = (n: number) => `${Math.ceil(n / 1024)} KB`;

/** Too many, or too big together (decoded bytes)? Cheap: the page asks before reading files. */
export function imageCountProblem(
	count: number,
	bytes: number,
	/** What the cap is for: a chat message, or a ticket's images (FOX-97), or a blocker's (FOX-176). */
	per: ImagesOf = "message",
): string | undefined {
	const max = per === "blocker" ? BLOCKER_IMAGE_MAX_COUNT : IMAGE_MAX_COUNT;
	if (count > max) return `At most ${max} images per ${per}`;
	if (bytes > IMAGE_MAX_BYTES)
		return `Images too large: ${kb(bytes)}; one ${per}'s images may total ${kb(IMAGE_MAX_BYTES)}`;
	return undefined;
}

/** Why this one image is not an image we take (type, base64, header), whatever its size. */
export function imageTypeProblem(img: ImageAttachment): string | undefined {
	if (!isImageType(img.mediaType))
		return `Unsupported image type: ${img.mediaType || "unknown"} (only PNG, JPEG, GIF, WebP)`;
	if (!img.data || !isBase64(img.data)) return "Image data is not base64";
	const sniffed = sniffImage(headOf(img.data));
	if (sniffed !== img.mediaType)
		return `File header does not match the type: says ${img.mediaType}, but the header ${sniffed ? `is ${sniffed}` : "is no known image format"}`;
	return undefined;
}

/** Why these images cannot be sent (in the owner's words), or undefined. */
export function imageProblem(
	images: ImageAttachment[],
	per: ImagesOf = "message",
): string | undefined {
	let total = 0;
	for (const img of images) {
		const problem = imageTypeProblem(img);
		if (problem) return problem;
		total += decodedSize(img.data);
	}
	return imageCountProblem(images.length, total, per);
}

const megabytes = (n: number) => `${(n / 1024 / 1024).toFixed(2)} MB`;

function motionImageProblem({
	motion,
	pictures,
}: MotionImage): string | undefined {
	if (motion.mediaType !== MOTION_TYPE)
		return `A motion must be ${MOTION_TYPE}, not ${motion.mediaType}`;
	if (!isBase64(motion.data)) return "Motion data is not base64";
	let size = decodedSize(motion.data);
	for (const [name, picture] of Object.entries(pictures)) {
		const problem = imageTypeProblem(picture);
		if (problem) return `${name}: ${problem}`;
		size += decodedSize(picture.data);
	}
	if (size > ANIMATION_MAX_BYTES)
		return `Motion too large: ${megabytes(size)}; its JSON and pictures together may total ${megabytes(ANIMATION_MAX_BYTES)}, and they are never made smaller`;
	try {
		const bytes = Uint8Array.from(atob(motion.data), (c) => c.charCodeAt(0));
		return motionFilesProblem(
			parseMotion(new TextDecoder().decode(bytes)),
			Object.keys(pictures),
		);
	} catch (e) {
		return (e as Error).message;
	}
}

/**
 * Why a blocker cannot show these, or undefined: an animation is one picture
 * (FOX-293), its different cells together (FOX-340), a motion one with its
 * JSON and pieces together, and each picture has its
 * size cap to itself (FOX-312).
 */
export function blockerImagesProblem(
	images: BlockerImage[],
): string | undefined {
	for (const img of images) {
		if (isMotion(img)) {
			const problem = motionImageProblem(img);
			if (problem) return problem;
			continue;
		}
		let size = 0;
		const animated = isAnimation(img);
		if (animated) {
			const problem = cellTimesProblem(img.cells.map((c) => c.ms));
			if (problem) return problem;
		}
		for (const pic of packImage(img).pictures) {
			const problem = imageTypeProblem(pic);
			if (problem) return problem;
			size += decodedSize(pic.data);
		}
		if (animated && size > ANIMATION_MAX_BYTES)
			return `Animation too large: ${kb(size)}; the different cells of one may total ${kb(ANIMATION_MAX_BYTES)}`;
		if (!animated && size > IMAGE_MAX_BYTES)
			return `Image too large: ${kb(size)}; each image may be ${kb(IMAGE_MAX_BYTES)}`;
	}
	return imageCountProblem(images.length, 0, "blocker");
}
