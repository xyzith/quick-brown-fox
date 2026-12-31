/** The longest one cell, or one time point of a motion, may stand. */
export const CELL_MAX_MS = 60_000;

/**
 * A motion: piece pictures and, for each time point, numbers that say where
 * their points are. What each field means: `art/motion.md`. It is data only:
 * the runner and the hub both check it here, and the page only ever reads
 * these fields as pictures and numbers.
 */
export interface Motion {
	width: number;
	height: number;
	/** By file name. No points: a rectangle, moved by its four corners. */
	pictures: Record<string, MotionMesh>;
	/** Layers from back to front. */
	frames: Record<string, MotionLayer[]>;
	keys: MotionKey[];
	/** The keys that repeat, `to` not included; without it the motion plays once. */
	loop?: [from: number, to: number];
}

export interface MotionMesh {
	/** x, y of each point in the picture, in its own pixels. */
	points?: number[];
	/** Three point numbers each. */
	triangles?: number[];
}

export interface MotionLayer {
	picture: string;
	/** x, y of each point in the motion's own pixels; without it the picture's own place. */
	to?: number[];
	alpha?: number;
}

export interface MotionKey {
	frame: string;
	ms: number;
	/** The last ms of this key in which it changes into the next; none = hold, then cut. */
	tween?: number;
	/** Draws per second of that change; none = as the screen refreshes. */
	fps?: number;
}

/** The time point a motion rests on: a loop's first, else its last. */
export function restKey(motion: Motion): number {
	return motion.loop?.[0] ?? motion.keys.length - 1;
}

const MAX_SIDE = 4096;
const MAX_PICTURES = 64;
const MAX_POINTS = 5000;
/** A grid has about two triangles a point; more would only draw over itself. */
const MAX_TRIANGLES = 2 * MAX_POINTS;
const MAX_FRAMES = 500;
const MAX_LAYERS = 64;
const MAX_KEYS = 1000;
const MAX_COORDINATE = 10_000;
const MAX_FPS = 60;
/** Also a file name of its own: the runner reads it from the motion's folder. */
const NAME = /^[A-Za-z0-9][\w.-]{0,99}$/;

function fail(text: string): never {
	throw new Error(text);
}

const shown = (v: unknown) => (JSON.stringify(v) ?? String(v)).slice(0, 60);

type Fields = Record<string, unknown>;

/** `v` as an object with no field but `known`: a misspelt one would silently do nothing. */
function objectAt(where: string, v: unknown, known?: string[]): Fields {
	if (typeof v !== "object" || v === null || Array.isArray(v))
		fail(`${where} must be an object`);
	const extra = known && Object.keys(v).find((k) => !known.includes(k));
	if (extra !== undefined)
		fail(`${where} has an unknown field ${shown(extra)}`);
	return v as Fields;
}

function wholeAt(where: string, v: unknown, min: number, max: number): number {
	if (!Number.isInteger(v) || Number(v) < min || Number(v) > max)
		fail(
			`${where} must be a whole number from ${min} to ${max}, not ${shown(v)}`,
		);
	return Number(v);
}

function numbersAt(where: string, v: unknown): number[] {
	if (!Array.isArray(v)) fail(`${where} must be a list of numbers`);
	const bad = v.findIndex(
		(n) => typeof n !== "number" || !(Math.abs(n) <= MAX_COORDINATE),
	);
	if (bad >= 0)
		fail(
			`${where}[${bad}] must be a number from -${MAX_COORDINATE} to ${MAX_COORDINATE}, not ${shown(v[bad])}`,
		);
	return v;
}

function entriesAt(where: string, v: unknown, max: number) {
	const entries = Object.entries(objectAt(where, v));
	if (entries.length < 1 || entries.length > max)
		fail(`${where} must have 1 to ${max} entries, not ${entries.length}`);
	const bad = entries.find(([name]) => !NAME.test(name));
	if (bad)
		fail(
			`${where}: ${shown(bad[0])} is not a plain name (letters, digits, ".", "_" and "-", starting with a letter or digit, at most 100)`,
		);
	return entries;
}

function listAt(where: string, v: unknown, max: number): unknown[] {
	if (!Array.isArray(v) || v.length < 1 || v.length > max)
		fail(`${where} must be a list of 1 to ${max} entries`);
	return v;
}

/** How many numbers a layer's `to` needs for this picture. */
function checkMesh(where: string, v: unknown): number {
	const mesh = objectAt(where, v, ["points", "triangles"]);
	if (mesh.points === undefined && mesh.triangles === undefined) return 8;
	const points = numbersAt(`${where}.points`, mesh.points);
	if (points.length % 2 || points.length < 6 || points.length > MAX_POINTS * 2)
		fail(`${where}.points must be x, y of 3 to ${MAX_POINTS} points`);
	const corners = mesh.triangles;
	if (
		!Array.isArray(corners) ||
		corners.length % 3 ||
		corners.length < 3 ||
		corners.length > MAX_TRIANGLES * 3
	)
		fail(
			`${where}.triangles must be three point numbers for each of 1 to ${MAX_TRIANGLES} triangles`,
		);
	corners.forEach((c, i) => {
		wholeAt(`${where}.triangles[${i}]`, c, 0, points.length / 2 - 1);
	});
	return points.length;
}

/** Checks everything, so that a player needs no checks; throws the reason. */
function checkMotion(v: unknown): Motion {
	const motion = objectAt("motion", v, [
		"width",
		"height",
		"pictures",
		"frames",
		"keys",
		"loop",
	]);
	wholeAt("width", motion.width, 1, MAX_SIDE);
	wholeAt("height", motion.height, 1, MAX_SIDE);
	const lengths = new Map(
		entriesAt("pictures", motion.pictures, MAX_PICTURES).map(([name, mesh]) => [
			name,
			checkMesh(`pictures[${shown(name)}]`, mesh),
		]),
	);
	const frames = entriesAt("frames", motion.frames, MAX_FRAMES);
	for (const [name, layers] of frames) {
		const where = `frames[${shown(name)}]`;
		listAt(where, layers, MAX_LAYERS).forEach((entry, i) => {
			const at = `${where}[${i}]`;
			const layer = objectAt(at, entry, ["picture", "to", "alpha"]);
			const length = lengths.get(layer.picture as string);
			if (length === undefined)
				fail(`${at}.picture ${shown(layer.picture)} is not in pictures`);
			if (layer.to !== undefined) {
				const to = numbersAt(`${at}.to`, layer.to);
				if (to.length !== length)
					fail(
						`${at}.to must have ${length} numbers, x and y of each point of ${shown(layer.picture)}, not ${to.length}`,
					);
			}
			const { alpha } = layer;
			if (
				alpha !== undefined &&
				!(typeof alpha === "number" && alpha >= 0 && alpha <= 1)
			)
				fail(`${at}.alpha must be a number from 0 to 1, not ${shown(alpha)}`);
		});
	}
	const names = new Set<unknown>(frames.map(([name]) => name));
	const keys = listAt("keys", motion.keys, MAX_KEYS);
	keys.forEach((entry, i) => {
		const at = `keys[${i}]`;
		const key = objectAt(at, entry, ["frame", "ms", "tween", "fps"]);
		if (!names.has(key.frame))
			fail(`${at}.frame ${shown(key.frame)} is not in frames`);
		const ms = wholeAt(`${at}.ms`, key.ms, 1, CELL_MAX_MS);
		if (key.tween !== undefined) wholeAt(`${at}.tween`, key.tween, 0, ms);
		if (key.fps !== undefined) wholeAt(`${at}.fps`, key.fps, 1, MAX_FPS);
	});
	if (motion.loop !== undefined) {
		const loop = motion.loop;
		if (!Array.isArray(loop) || loop.length !== 2)
			fail("loop must be [from, to], two key numbers");
		const from = wholeAt("loop[0]", loop[0], 0, keys.length - 1);
		wholeAt("loop[1]", loop[1], from + 1, keys.length);
	}
	return v as Motion;
}

/** The motion in this JSON text; throws why it is none. */
export function parseMotion(json: string): Motion {
	let v: unknown;
	try {
		v = JSON.parse(json);
	} catch {
		return fail("Bad motion: not JSON");
	}
	try {
		return checkMotion(v);
	} catch (e) {
		return fail(`Bad motion: ${(e as Error).message}`);
	}
}

/** Why the files sent with a motion are not the ones it names, or undefined. */
export function motionFilesProblem(
	motion: Motion,
	files: string[],
): string | undefined {
	const named = Object.keys(motion.pictures);
	const missing = named.find((name) => !files.includes(name));
	if (missing) return `Bad motion: its picture ${missing} is missing`;
	const extra = files.find((name) => !named.includes(name));
	return extra && `Bad motion: ${extra} is not in its pictures`;
}
