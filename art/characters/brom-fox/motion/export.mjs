// Writes Brom Fox's motions (art/motion.md): the done pose's deep breath, the blocked pose and the working actions she
// moves in as one piece, as piece pictures and the numbers that say where their points are.
//
//   node art/characters/brom-fox/motion/export.mjs                  writes the JSON files and pieces to hub/web/assets/fox/motion/
//   node art/characters/brom-fox/motion/export.mjs --out DIR        writes them somewhere else
//   node art/characters/brom-fox/motion/export.mjs --pictures DIR   also draws every frame of the timetable as DIR/<frame>.webp, for
//                                                                  checking: without the swinging tail, the blinks and the faces
//
// Needs the repo's own packages (npm ci) and Playwright's Chromium (.claude/skills/browser-e2e/SKILL.md).
//
// The movement: ../breath/keys.js and mesh.js (the breath), ../poses/moves.js (everything else), ../poses/tails.js (how a
// tail bends). The order and the times, when the tail swings and when she blinks are in MOTIONS below. The frames of --pictures are drawn pixel by pixel (mesh.js's warp), not by the page's player, so
// that a mistake of the one shows against the other.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { BREATH, PROUD } from "../breath/keys.js";
import { bend, lasts, swing, TAILS } from "../poses/tails.js";
const { chromium } = createRequire(import.meta.resolve("../../../../runner/package.json"))("playwright");

// ---- the timetable: [frame, ms, tween, face]; without tween, `tweenOf`; face: pictures laid over the head ----

const times = (n, list) => Array.from({ length: n }, () => list).flat();
/** Reads for `ms`, turns the sheet over and lets it float away. */
const leaf = (ms) => [["working-papers", ms], ...[130, 170, 130, 130, 140, 140, 150, 160].map((ms, i) => [`working-papers-${i + 1}`, ms])];
/** Sits down, types, stops for a moment and types again, over and over, stands up. */
const sit = (name, typing) => ({
	down: [[`${name}-down-1`, 200], [`${name}-down-2`, 200]],
	round: [...times(5, typing), [name, 1950], ...times(3, typing), [name, 300]],
	up: [[`${name}-down-2`, 150], [`${name}-down-1`, 150]],
});

/** When the tail swings (poses/tails.js): all of these the same way. */
const swings = (starts, how) => starts.map((at) => ({ at, ...how }));

/**
 * File name -> `round`: what is played over and over, `down` and `up`: what comes once before and after it. swings, blinks (when
 * her eyes close, for BLINK ms): ms of the round; downSwings: ms of `down`.
 */
const MOTIONS = {
	// The breath, once; then she stands there, proud, until the tail is still, and on.
	done: {
		down: [...BREATH.map(({ ms, face }, i) => [`done-breath-${i}`, ms, ms, face]), ["done", 1900, 0, PROUD]],
		downSwings: swings([400], { ms: 1500, deg: 8, lag: 900, back: 0.4 }),
		round: [["done", 7500, 0, PROUD]],
		blinks: [2200, 5600],
	},
	// The stare, a breath in, then the sigh.
	blocked: {
		round: [
			["blocked", 8000],
			["blocked-sigh-1", 160], ["blocked-sigh-2", 180], ["blocked-sigh-3", 420], ["blocked-sigh-4", 80],
			["blocked-hips-1", 90], ["blocked-hips-2", 110], ["blocked-hips-3", 160], ["blocked-hips-4", 220], ["blocked-hips-5", 1700],
			["blocked-hips-4", 160], ["blocked-hips-2", 110], ["blocked-sigh-5", 90],
			["blocked", 300],
		],
		blinks: [4000],
	},
	"working-think": {
		round: [
			["working-think", 4660], ["working-think-half", 140],
			...times(6, [["working-think-type-1", 120], ["working-think-type-3", 110], ["working-think-type-2", 90], ["working-think-type-1", 130], ["working-think-type-2", 90], ["working-think-type-3", 110]]),
			["working-think-half", 140],
		],
		swings: swings([300, 2200, 4100, 6000], { ms: 1400, deg: 16, lag: 800, back: 0.4 }),
		blinks: [450, 4050],
	},
	"working-papers": { round: [2200, 1500, 2700].flatMap(leaf), blinks: [600, 840, 6500] },
	"working-sitl": {
		...sit("working-sitl", [["working-sitl", 120], ["working-sitl-type-2", 110], ["working-sitl-type-1", 90], ["working-sitl", 130], ["working-sitl-type-1", 90], ["working-sitl-type-2", 110]]),
		swings: swings([2800], { ms: 1400, deg: -34, lag: 850, back: 0.5 }),
		blinks: [3350, 7230],
	},
	"working-sitr": {
		...sit("working-sitr", [["working-sitr", 90], ["working-sitr-type-1", 120], ["working-sitr", 80], ["working-sitr-type-2", 120]]),
		swings: swings([1700], { ms: 1400, deg: 34, lag: 850, back: 0.5 }),
		blinks: [2150, 5310],
	},
};

/** How long a frame takes to turn into the next: all of a short one, the end of one she rests in. */
const tweenOf = (ms) => (ms > 300 ? 160 : ms);

/** The closed eye laid over each picture while she blinks; the blocked pose has a whole picture with closed eyes instead. */
const EYES = { done: "done-brow-eye", "working-think": "think-eye", "working-papers": "papers-eye", "working-sitl": "sitl-eye", "working-sitr": "sitr-eye" };
const SHUT = { "blocked.webp": "blocked-closed.webp" };
const BLINK = 120;
/** ms between two shapes of a swinging tail. */
const GRID = 110;

// ---- the numbers, worked out in Chromium, which reads the pictures ----

const { values } = parseArgs({ options: { out: { type: "string" }, pictures: { type: "string" } } });
const read = (file) => readFileSync(new URL(file, import.meta.url));
const js = (text) => `data:text/javascript;base64,${Buffer.from(text).toString("base64")}`;
const mesh = js(read("../breath/mesh.js"));
const files = {};
for (const f of readdirSync(new URL("../poses/src/", import.meta.url))) files[f] = read(`../poses/src/${f}`);

const browser = await chromium.launch();
const page = await browser.newPage();
const { grids, frames, drawn, heads } = await page.evaluate(async ({ mesh, moves, breath, tails, pictures, draw }) => {
	const { move, warp } = await import(mesh);
	const { CELLS } = await import(moves);
	const stepOf = (name) => (tails.includes(name) ? 8 : 16); // px between the mesh's points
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
	/** Where each frame of the breath takes the corners of a picture laid over the head, which turns as one piece: from two of its points. */
	const heads = {};
	for (const [name, k] of Object.entries(breath)) {
		layers[name] = [{ picture: "done-tail.webp" }, { picture: "done-bare.webp", bend: (x, y) => move(k, x, y) }];
		const at = (x, y) => { const [dx, dy] = move(k, x, y); return [x + dx, y + dy]; };
		const [o, x, y] = [at(300, 100), at(301, 100), at(300, 101)];
		heads[name] = [[0, 0], [560, 0], [0, 800], [560, 800]].flatMap(([a, b]) => [0, 1].map((n) => o[n] + (a - 300) * (x[n] - o[n]) + (b - 100) * (y[n] - o[n])));
	}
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
		const { width, height, data } = pixels[name], step = stepOf(name);
		const lines = (size) => [...Array(Math.ceil(size / step)).keys()].map((i) => i * step).concat(size);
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
	const bent = new Set(Object.values(layers).flat().filter((l) => l.bend).map((l) => l.picture).concat(tails));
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
	return { grids, frames, drawn, heads };
}, {
	mesh,
	moves: js(read("../poses/moves.js").toString().replace("../breath/mesh.js", mesh)),
	// The breath begins and ends in the pose itself.
	breath: { ...Object.fromEntries(BREATH.map((k, i) => [`done-breath-${i}`, k])), done: BREATH[0] },
	tails: Object.keys(TAILS).map((t) => `${t}.webp`),
	pictures: Object.fromEntries(Object.entries(files).map(([f, data]) => [f, `data:image/webp;base64,${data.toString("base64")}`])),
	draw: values.pictures !== undefined,
});
await browser.close();

// ---- the timetable with the swings, the blinks and the faces put into it ----

const round2 = (v) => Math.round(v * 100) / 100 || 0;
const pointsOf = (picture) => grids[picture]?.points ?? [0, 0, 560, 0, 0, 800, 560, 800];
/** One part of a motion, from its frames in `list` on into `next`: [layers, ms] for every point in time where something changes. */
function section(name, list, next, swings = [], blinks = []) {
	const turn = swing(swings), starts = [], cuts = new Set([0]);
	let end = 0;
	for (const [frame, ms, tween = tweenOf(ms), face = []] of list) {
		// The face changes at once while the head moves on: the old one goes along until 1 ms before.
		if (starts.length && String(starts.at(-1).face) !== String(face)) cuts.add(end - 1);
		starts.push({ frame, from: end, ms, tween, face });
		cuts.add(end).add(end + ms - tween);
		end += ms;
	}
	for (const s of swings) for (let t = s.at; t < Math.min(end, s.at + lasts(s) + GRID); t += GRID) cuts.add(t);
	for (const at of blinks) cuts.add(at).add(at + BLINK);
	const at = [...cuts].filter((t) => t < end).sort((a, b) => a - b);
	return at.map((t, i) => {
		const k = starts.findLastIndex((s) => s.from <= t), { frame, from, ms, tween, face } = starts[k], then = starts[k + 1]?.frame ?? next ?? frame;
		const share = tween ? Math.max(0, (t - from - ms + tween) / tween) : 0, others = [...frames[then]];
		const shut = blinks.some((b) => t >= b && t < b + BLINK);
		const layers = frames[frame].map((l) => {
			const j = others.findIndex((o) => o.picture === l.picture), other = j < 0 ? l : others.splice(j, 1)[0];
			const points = pointsOf(l.picture), a = l.to ?? points, b = other.to ?? points;
			let to = a.map((v, n) => round2(v + (b[n] - v) * share));
			const tail = TAILS[l.picture.replace(".webp", "")];
			if (tail && swings.length) {
				const move = bend(tail, (u) => turn(u, t));
				to = to.map((v, n) => round2(v + move(points[n & ~1], points[n | 1])[n & 1]));
			}
			const alpha = (l.alpha ?? 1) + ((other.alpha ?? 1) - (l.alpha ?? 1)) * share;
			return { picture: (shut && SHUT[l.picture]) || l.picture, ...(to.some((v, n) => v !== points[n]) && { to }), ...(alpha < 1 && { alpha: round2(alpha) }) };
		});
		const over = shut && EYES[name] ? [...face, EYES[name]] : face;
		const corners = heads[frame]?.map((v, n) => round2(v + (heads[then][n] - v) * share));
		for (const p of over) layers.push({ picture: `${p}.webp`, ...(corners?.some((v, n) => v !== pointsOf("")[n]) && { to: corners }) });
		return [layers, (at[i + 1] ?? end) - t];
	});
}

const out = values.out ?? fileURLToPath(new URL("../../../../hub/web/assets/fox/motion/", import.meta.url));
mkdirSync(out, { recursive: true });
for (const [name, { down = [], downSwings, round, swings, blinks, up = [] }] of Object.entries(MOTIONS)) {
	const names = new Map(), keys = [], ends = [];
	const parts = { down: section(name, down, undefined, downSwings), round: section(name, round, up.length ? undefined : round[0][0], swings, blinks), up: section(name, up) };
	for (const [part, moments] of Object.entries(parts)) {
		const first = keys.length;
		for (const [layers, ms] of moments) {
			const id = JSON.stringify(layers);
			if (!names.has(id)) names.set(id, `${part}-${names.size}`);
			const last = keys.at(-1);
			if (keys.length > first && last.frame === names.get(id)) { last.ms += ms; last.move = ms; } else keys.push({ frame: names.get(id), ms, move: ms });
		}
		ends.push(keys.length);
	}
	const byName = Object.fromEntries([...names].map(([id, n]) => [n, JSON.parse(id)]));
	// It moves into the next frame all the time, unless that is another picture or the same place.
	const same = (a, b) => a.every((l) => { const o = b.find((x) => x.picture === l.picture); return !o || JSON.stringify([o.to, o.alpha]) === JSON.stringify([l.to, l.alpha]); });
	for (const [i, k] of keys.entries()) {
		const { move } = k;
		delete k.move;
		if (i + 1 === ends[0] || (up.length && i + 1 === ends[1])) continue; // another pose follows: a cut
		const next = keys[i + 1] ?? (up.length ? undefined : keys[ends[0]]);
		if (next && !same(byName[k.frame], byName[next.frame])) k.tween = move;
	}
	const pieces = [...new Set(Object.values(byName).flatMap((f) => f.map((l) => l.picture)))];
	const motion = { width: 560, height: 800, pictures: Object.fromEntries(pieces.map((p) => [p, grids[p] ?? {}])), frames: byName, keys, loop: [ends[0], ends[1]] };
	writeFileSync(`${out}/${name}.json`, JSON.stringify(motion));
	for (const p of pieces) writeFileSync(`${out}/${p}`, files[p]);
}
if (values.pictures) {
	mkdirSync(values.pictures, { recursive: true });
	for (const [frame, picture] of Object.entries(drawn)) writeFileSync(`${values.pictures}/${frame}.webp`, Buffer.from(picture, "base64"));
}
