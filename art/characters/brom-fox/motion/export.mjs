// Writes Brom Fox's motions (art/motion.md): the done pose's deep breath, the blocked pose and the working actions she
// moves in as one piece, as piece pictures and the numbers that say where their points are.
//
//   node art/characters/brom-fox/motion/export.mjs                  writes the JSON files and pieces to hub/web/assets/fox/motion/
//   node art/characters/brom-fox/motion/export.mjs --out DIR        writes them somewhere else
//   node art/characters/brom-fox/motion/export.mjs --pictures DIR   also draws every frame as DIR/<frame>.webp, for checking
//
// Needs the repo's own packages (npm ci) and Playwright's Chromium (.claude/skills/browser-e2e/SKILL.md).
//
// The movement: ../breath/keys.js and mesh.js (the breath), ../poses/moves.js (everything else). The order and the times
// are in MOTIONS below. The frames of --pictures are drawn pixel by pixel (mesh.js's warp), not by the page's player, so
// that a mistake of the one shows against the other.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { BREATH } from "../breath/keys.js";
const { chromium } = createRequire(import.meta.resolve("../../../../runner/package.json"))("playwright");

// ---- the timetable: [frame, ms, tween]; without tween, `tweenOf` ----

const times = (n, list) => Array.from({ length: n }, () => list).flat();
/** The tail's sway: the frames `<name>-tail-1` to `-<n>` and back. */
const sway = (name, n) => Array.from({ length: 2 * n - 1 }, (_, i) => [`${name}-tail-${n - Math.abs(n - 1 - i)}`, 190]);
/** Reads for `ms`, turns the sheet over and lets it float away. */
const leaf = (ms) => [["working-papers", ms], ...[130, 170, 130, 130, 140, 140, 150, 160].map((ms, i) => [`working-papers-${i + 1}`, ms])];
/** Sits down, types and sways her tail over and over, stands up. */
const sit = (name, typing) => ({
	down: [[`${name}-down-1`, 200], [`${name}-down-2`, 200]],
	round: [...times(5, typing), [name, 500], ...sway(name, 3), [name, 500], ...times(3, typing), [name, 300]],
	up: [[`${name}-down-2`, 150], [`${name}-down-1`, 150]],
});

/** File name -> what is played over and over, and what comes once before and after it; without `round` it plays once. */
const MOTIONS = {
	done: { down: [...BREATH.map(({ ms, tween }, i) => [i ? `done-breath-${i}` : "done", ms, tween]), ["done", 1000]] },
	// The stare, a breath in, then the sigh.
	blocked: {
		round: [
			["blocked", 8000],
			["blocked-sigh-1", 160], ["blocked-sigh-2", 180], ["blocked-sigh-3", 420], ["blocked-sigh-4", 80],
			["blocked-hips-1", 90], ["blocked-hips-2", 110], ["blocked-hips-3", 160], ["blocked-hips-4", 220], ["blocked-hips-5", 1700],
			["blocked-hips-4", 160], ["blocked-hips-2", 110], ["blocked-sigh-5", 90],
			["blocked", 300],
		],
	},
	"working-think": {
		round: [
			["working-think", 900], ...sway("working-think", 4),
			["working-think", 500], ...sway("working-think", 4),
			["working-think", 600], ["working-think-half", 140],
			...times(6, [["working-think-type-1", 120], ["working-think-type-3", 110], ["working-think-type-2", 90], ["working-think-type-1", 130], ["working-think-type-2", 90], ["working-think-type-3", 110]]),
			["working-think-half", 140],
		],
	},
	"working-papers": { round: [2200, 1500, 2700].flatMap(leaf) },
	"working-sitl": sit("working-sitl", [["working-sitl", 120], ["working-sitl-type-2", 110], ["working-sitl-type-1", 90], ["working-sitl", 130], ["working-sitl-type-1", 90], ["working-sitl-type-2", 110]]),
	"working-sitr": sit("working-sitr", [["working-sitr", 90], ["working-sitr-type-1", 120], ["working-sitr", 80], ["working-sitr-type-2", 120]]),
};

/** How long a frame takes to turn into the next: all of a short one, the end of one she rests in. */
const tweenOf = (ms) => (ms > 300 ? 160 : ms);

// ---- the numbers, worked out in Chromium, which reads the pictures ----

const { values } = parseArgs({ options: { out: { type: "string" }, pictures: { type: "string" } } });
const read = (file) => readFileSync(new URL(file, import.meta.url));
const js = (text) => `data:text/javascript;base64,${Buffer.from(text).toString("base64")}`;
const mesh = js(read("../breath/mesh.js"));
const files = { "done.webp": read("../breath/done.webp") };
for (const f of readdirSync(new URL("../poses/src/", import.meta.url))) files[f] = read(`../poses/src/${f}`);

const browser = await chromium.launch();
const page = await browser.newPage();
const { grids, frames, drawn } = await page.evaluate(async ({ mesh, moves, breath, pictures, draw }) => {
	const { move, warp } = await import(mesh);
	const { CELLS } = await import(moves);
	const STEP = 16; // px between the mesh's points
	const images = {}, pixels = {}, grids = {};
	for (const [name, url] of Object.entries(pictures)) {
		const img = new Image(); img.src = url; await img.decode();
		const g = new OffscreenCanvas(img.width, img.height).getContext("2d", { willReadFrequently: true });
		g.drawImage(img, 0, 0);
		images[name] = img; pixels[name] = g.getImageData(0, 0, img.width, img.height);
	}

	/** Every frame's layers from back to front: a picture, how it is bent, and where the bent picture lies. */
	const layers = {};
	const place = (deg, [fx, fy], [tx, ty]) => {
		const a = (deg * Math.PI) / 180, [c, s] = [Math.cos(a), Math.sin(a)];
		return [c, s, -s, c, tx - c * fx + s * fy, ty - s * fx - c * fy]; // as setTransform takes it
	};
	for (const [i, k] of breath.entries()) layers[i ? `done-breath-${i}` : "done"] = [{ picture: "done.webp", bend: i ? (x, y) => move(k, x, y) : undefined }];
	for (const [name, { from, move, hands = [], behind = [] }] of Object.entries(CELLS)) layers[name] = [
		...behind.map(({ piece, at, root, move, deg = 0, alpha = 1 }) => {
			const picture = `${piece}.webp`, { width, height } = images[picture];
			return { picture, bend: move, place: place(deg, root ?? [width / 2, height / 2], at), alpha };
		}).reverse(),
		{ picture: `${from}.webp`, bend: move },
		...hands.map(({ piece, deg, at }) => ({ picture: `${piece}.webp`, place: place(deg, at, at) })),
	];

	/** A mesh over all of the picture that is not empty. */
	const grid = (name) => {
		const { width, height, data } = pixels[name];
		const lines = (size) => [...Array(Math.ceil(size / STEP)).keys()].map((i) => i * STEP).concat(size);
		const xs = lines(width), ys = lines(height), points = [], triangles = [], ids = new Map();
		const id = (x, y) => {
			const key = `${x},${y}`;
			if (!ids.has(key)) { ids.set(key, points.length / 2); points.push(x, y); }
			return ids.get(key);
		};
		const drawnIn = (x0, y0, x1, y1) => {
			for (let y = Math.max(0, y0 - 2); y < Math.min(height, y1 + 2); y++) for (let x = Math.max(0, x0 - 2); x < Math.min(width, x1 + 2); x++) if (data[(y * width + x) * 4 + 3]) return true;
			return false;
		};
		for (let r = 1; r < ys.length; r++) for (let c = 1; c < xs.length; c++) {
			const [x0, y0, x1, y1] = [xs[c - 1], ys[r - 1], xs[c], ys[r]];
			if (!drawnIn(x0, y0, x1, y1)) continue;
			const [tl, tr, bl, br] = [id(x0, y0), id(x1, y0), id(x0, y1), id(x1, y1)];
			triangles.push(tl, tr, bl, tr, br, bl);
		}
		return { points, triangles };
	};
	const bent = new Set(Object.values(layers).flat().filter((l) => l.bend).map((l) => l.picture));
	for (const name of bent) grids[name] = grid(name);
	const round = (v) => Math.round(v * 100) / 100 || 0;
	const frames = Object.fromEntries(Object.entries(layers).map(([frame, list]) => [frame, list.map(({ picture, bend, place, alpha = 1 }) => {
		const { width: w, height: h } = images[picture];
		const points = grids[picture]?.points ?? [0, 0, w, 0, 0, h, w, h], to = [];
		for (let i = 0; i < points.length; i += 2) {
			let [x, y] = [points[i], points[i + 1]];
			if (bend) { const [dx, dy] = bend(x, y); x += dx; y += dy; }
			if (place) [x, y] = [place[0] * x + place[2] * y + place[4], place[1] * x + place[3] * y + place[5]];
			to.push(round(x), round(y));
		}
		return { picture, ...(to.some((v, i) => v !== points[i]) && { to }), ...(alpha < 1 && { alpha }) };
	})]));

	const drawn = {};
	if (draw) for (const [frame, list] of Object.entries(layers)) {
		const canvas = new OffscreenCanvas(560, 800), g = canvas.getContext("2d");
		for (const { picture, bend, place, alpha = 1 } of list) {
			// Room around the piece, so that a bent tip is not cut off.
			const { width, height } = images[picture], room = 40;
			const k = new OffscreenCanvas(width + 2 * room, height + 2 * room).getContext("2d", { willReadFrequently: true });
			k.drawImage(images[picture], room, room);
			if (bend) k.putImageData(warp(k.getImageData(0, 0, k.canvas.width, k.canvas.height), (x, y) => bend(x - room, y - room)), 0, 0);
			g.setTransform(...(place ?? [1, 0, 0, 1, 0, 0])); g.globalAlpha = alpha;
			g.drawImage(k.canvas, -room, -room);
		}
		drawn[frame] = new Uint8Array(await (await canvas.convertToBlob({ type: "image/webp", quality: 1 })).arrayBuffer()).toBase64(); // quality 1 is lossless WebP
	}
	return { grids, frames, drawn };
}, {
	mesh,
	moves: js(read("../poses/moves.js").toString().replace("../breath/mesh.js", mesh)),
	breath: BREATH,
	pictures: Object.fromEntries(Object.entries(files).map(([f, data]) => [f, `data:image/webp;base64,${data.toString("base64")}`])),
	draw: values.pictures !== undefined,
});
await browser.close();

const out = values.out ?? fileURLToPath(new URL("../../../../hub/web/assets/fox/motion/", import.meta.url));
mkdirSync(out, { recursive: true });
for (const [name, { down = [], round = [], up = [] }] of Object.entries(MOTIONS)) {
	const list = [...down, ...round, ...up];
	const used = [...new Set(list.map(([frame]) => frame))];
	const pieces = [...new Set(used.flatMap((frame) => frames[frame].map((l) => l.picture)))];
	const motion = {
		width: 560, height: 800,
		pictures: Object.fromEntries(pieces.map((p) => [p, grids[p] ?? {}])),
		frames: Object.fromEntries(used.map((frame) => [frame, frames[frame]])),
		// The last frame turns into nothing, except back into the start of its round.
		keys: list.map(([frame, ms, tween = tweenOf(ms)], i) => ({ frame, ms, ...((i < list.length - 1 || round.length && !up.length) && { tween }) })),
		...(round.length && { loop: [down.length, down.length + round.length] }),
	};
	writeFileSync(`${out}/${name}.json`, JSON.stringify(motion));
	for (const p of pieces) writeFileSync(`${out}/${p}`, files[p]);
}
if (values.pictures) {
	mkdirSync(values.pictures, { recursive: true });
	for (const [frame, picture] of Object.entries(drawn)) writeFileSync(`${values.pictures}/${frame}.webp`, Buffer.from(picture, "base64"));
}
