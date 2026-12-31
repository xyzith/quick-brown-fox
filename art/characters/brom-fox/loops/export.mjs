// Writes the motions Brom Fox plays over and over while she stands (art/motion.md): waiting (idle), typing (working) and
// waving (asking), as piece pictures and the numbers that say where their points are.
//
//   node art/characters/brom-fox/loops/export.mjs             writes the JSON files and pieces to hub/web/assets/fox/motion/
//   node art/characters/brom-fox/loops/export.mjs --out DIR   writes them somewhere else
//
// Needs the repo's own packages (npm ci) and Playwright's Chromium (.claude/skills/browser-e2e/SKILL.md).
//
// The movement: keys.js (the numbers), motions.js (the order and the layers), parts.js (how each part bends).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
const { chromium } = createRequire(import.meta.resolve("../../../../runner/package.json"))("playwright");

const { values } = parseArgs({ options: { out: { type: "string" } } });
const read = (file) => readFileSync(new URL(file, import.meta.url));
/** A module as a URL the page can import, with what it imports itself put in. */
const js = (file, needs = {}) => {
	let text = read(file).toString();
	for (const [name, url] of Object.entries(needs)) text = text.replace(name, url);
	return `data:text/javascript;base64,${Buffer.from(text).toString("base64")}`;
};
const mesh = js("../breath/mesh.js"), parts = js("parts.js", { "../breath/mesh.js": mesh });
const motions = js("motions.js", { "../breath/mesh.js": mesh, "./parts.js": parts });
const pictures = Object.fromEntries(readdirSync(new URL("src/", import.meta.url)).map((f) => [f.replace(".webp", ""), `data:image/webp;base64,${read(`src/${f}`).toString("base64")}`]));

const browser = await chromium.launch();
const page = await browser.newPage();
const made = await page.evaluate(async ({ parts, keys, pictures }) => {
	const { band, BODIES } = await import(parts);
	const { MOTIONS } = await import(keys);
	const W = 560, H = 800;
	const context = (w, h) => new OffscreenCanvas(w, h).getContext("2d", { willReadFrequently: true });

	// ---- the pictures ----

	/** Takes away what the cutting out left behind: nearly invisible pixels further than 2 px from anything drawn. */
	const clean = (g, w, h) => {
		const image = g.getImageData(0, 0, w, h), d = image.data;
		const nearDrawn = (x, y) => {
			for (let v = Math.max(0, y - 2); v <= Math.min(h - 1, y + 2); v++) for (let u = Math.max(0, x - 2); u <= Math.min(w - 1, x + 2); u++) if (d[(v * w + u) * 4 + 3] > 100) return true;
			return false;
		};
		for (let q = 0; q < w * h; q++) if (d[q * 4 + 3] && d[q * 4 + 3] <= 40 && !nearDrawn(q % w, Math.floor(q / w))) d.fill(0, q * 4, q * 4 + 4);
		g.putImageData(image, 0, 0);
	};
	const raw = {};
	for (const [name, url] of Object.entries(pictures)) {
		const img = new Image(); img.src = url; await img.decode();
		const { width: w, height: h } = img, g = context(w, h);
		g.drawImage(img, 0, 0);
		clean(g, w, h);
		raw[name] = { w, h, canvas: g.canvas, data: g.getImageData(0, 0, w, h).data };
	}
	/** Of `name` only what differs from `base`, and 2 px around it. */
	const differing = (base, name) => {
		const a = raw[base].data, b = raw[name].data, near = new Uint8Array(W * H), out = new ImageData(W, H), g = context(W, H);
		for (let q = 0; q < near.length; q++) {
			let sum = 0;
			for (let n = 0; n < 4; n++) sum += Math.abs(a[q * 4 + n] - b[q * 4 + n]);
			if (sum > 6) for (let y = -2; y < 3; y++) for (let x = -2; x < 3; x++) near[q + y * W + x] = 1;
		}
		for (let q = 0; q < near.length; q++) if (near[q]) for (let n = 0; n < 4; n++) out.data[q * 4 + n] = b[q * 4 + n];
		g.putImageData(out, 0, 0);
		return { w: W, h: H, canvas: g.canvas, data: out.data };
	};
	for (const k of [1, 2, 3]) raw[`fingers-${k}`] = differing("work", `work-t${k}`);
	raw["rest-arm"] = differing("rest-bare", "rest");

	// ---- the pieces: each cut out of its picture, with a mesh over it ----

	/** Pictures that take each other's place are cut out of the same box: they are scaled alike. */
	const SAME = [["rest", "rest-bare", "rest-headless"], ["work", "work-look"]];
	const boxOf = (name) => {
		const { w, h, data } = raw[name];
		let [x0, y0, x1, y1] = [w, h, 0, 0];
		for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (data[(y * w + x) * 4 + 3]) { x0 = Math.min(x0, x); x1 = Math.max(x1, x + 1); y0 = Math.min(y0, y); y1 = Math.max(y1, y + 1); }
		return [x0 - 2, y0 - 2, x1 + 2, y1 + 2];
	};
	const file = async (canvas) => new Uint8Array(await (await canvas.convertToBlob({ type: "image/webp", quality: 1 })).arrayBuffer()).toBase64(); // quality 1 is lossless WebP
	/** The straight arm is drawn larger than the figure: kept at this scale. */
	const ARM = 0.5;
	const armPiece = async (name) => {
		const { w, h, canvas } = raw[name], small = context(Math.round(w * ARM), Math.round(h * ARM));
		small.imageSmoothingQuality = "high";
		small.drawImage(canvas, 0, 0, small.canvas.width, small.canvas.height);
		const at = [Math.floor(257 * ARM) - 2, Math.floor(110 * ARM) - 2], g = context(Math.ceil(200 * ARM) + 4, Math.ceil(1050 * ARM) + 4);
		g.drawImage(small.canvas, -at[0], -at[1]);
		return { at, file: await file(g.canvas) };
	};
	const range = (a, b, step) => Array.from({ length: Math.max(0, Math.ceil((b - a) / step)) }, (_, i) => a + i * step);
	/** Which upper body of parts.js a piece is part of, if any. */
	const bodyOf = (name) => {
		if (/^(rest|mid|yawn)/.test(name) && name !== "rest-tail") return BODIES.rest;
		if (/^(work|fingers)/.test(name) && !/tail|shin/.test(name)) return BODIES.work;
		if (/^ask(ing-eye)?$/.test(name)) return BODIES.ask;
	};
	/** The mesh's lines, x and y: close where the neck, the chest and the hair beside the face bend. */
	const linesOf = (name, [x0, y0, x1, y1]) => {
		const B = bodyOf(name);
		let xs = range(x0, x1, 10), ys = range(y0, y1, 10);
		if (/^work(-look)?$/.test(name)) { xs = range(x0, x1, 8); ys = [...range(y0, 340, 8), ...range(340, y1, 90)]; } // she turns: bent more finely
		else if (B) {
			const [a, b] = B.face, [neck] = B.neck;
			xs = [...range(x0, x1, 16), a - 18, a - 12, a - 6, a, b - 8, b - 3, b + 3, b + 8];
			ys = [...range(y0, B.chest[0], 10), ...range(...B.chest, 8), ...range(B.chest[1], y1, 90), ...B.neck, neck + 5, neck + 10, neck + 15];
		}
		const tidy = (list, a, b) => [...new Set([...list, b].filter((v) => v >= a && v <= b))].sort((p, q) => p - q).filter((v, i, all) => i === 0 || i === all.length - 1 || v - all[i - 1] > 1);
		return [tidy(xs, x0, x1), tidy(ys, y0, y1)];
	};
	const bodyPiece = async (name) => {
		const boxes = (SAME.find((group) => group.includes(name)) ?? [name]).map(boxOf);
		const box = [0, 1, 2, 3].map((i) => Math[i < 2 ? "min" : "max"](...boxes.map((b) => b[i]))), [x0, y0, x1, y1] = box;
		const { w, h, canvas, data } = raw[name], g = context(x1 - x0, y1 - y0);
		g.drawImage(canvas, -x0, -y0);
		const [xs, ys] = linesOf(name, box), points = [], triangles = [], ids = new Map();
		const id = (x, y) => {
			const key = `${x},${y}`;
			if (!ids.has(key)) { ids.set(key, points.length / 2); points.push(x, y); }
			return ids.get(key);
		};
		const drawnIn = (a, b, c, d) => {
			for (let y = Math.max(0, Math.floor(b) - 2); y < Math.min(h, d + 2); y++) for (let x = Math.max(0, Math.floor(a) - 2); x < Math.min(w, c + 2); x++) if (data[(y * w + x) * 4 + 3]) return true;
			return false;
		};
		for (let r = 1; r < ys.length; r++) for (let c = 1; c < xs.length; c++) {
			if (!drawnIn(xs[c - 1], ys[r - 1], xs[c], ys[r])) continue;
			const [tl, tr, bl, br] = [id(xs[c - 1], ys[r - 1]), id(xs[c], ys[r - 1]), id(xs[c - 1], ys[r]), id(xs[c], ys[r])];
			triangles.push(tl, tr, bl, tr, br, bl);
		}
		return { at: [x0, y0], file: await file(g.canvas), points, triangles };
	};
	const pieces = {};
	const pieceOf = async (name) => (pieces[name] ??= await (name.startsWith("arm") ? armPiece(name) : bodyPiece(name)));

	// ---- the motions ----

	const round = (v) => Math.round(v * 100) / 100 || 0;
	const made = {};
	for (const [name, list] of Object.entries(MOTIONS)) {
		const frames = {}, names = new Map(), keys = [], used = {};
		for (const k of list) {
			const layers = [];
			for (const { src, move, arm, alpha } of k.layers) {
				const piece = await pieceOf(src);
				let { points, triangles } = piece, to = [];
				if (arm) {
					const [shoulder, upper, fore, how = {}] = arm;
					({ points, to, triangles } = band(shoulder, upper, fore, how, ARM));
				} else for (let i = 0; i < points.length; i += 2) {
					const [x, y] = [points[i], points[i + 1]], [dx, dy] = move ? move(x, y) : [0, 0];
					to.push(x + dx, y + dy);
				}
				used[src] = { points: points.map((v, i) => round(v - piece.at[i % 2])), triangles };
				layers.push({ picture: `${src}.webp`, to: to.map(round), ...(alpha !== undefined && { alpha: round(alpha) }) });
			}
			const id = JSON.stringify(layers);
			if (!names.has(id)) {
				let frame = k.name;
				for (let i = 2; frames[frame]; i++) frame = `${k.name}-${i}`;
				names.set(id, frame);
				frames[frame] = layers;
			}
			// It moves all the time; a key of 1 ms is there for a change of pictures: a cut.
			keys.push({ frame: names.get(id), ms: k.ms, ...(k.ms > 1 && { tween: k.ms }) });
		}
		const motion = { width: W, height: H, pictures: Object.fromEntries(Object.entries(used).map(([p, m]) => [`${p}.webp`, m])), frames, keys, loop: [0, keys.length] };
		made[name] = { json: JSON.stringify(motion), files: Object.fromEntries(Object.keys(used).map((p) => [`${p}.webp`, pieces[p].file])) };
	}
	return made;
}, { parts, keys: js("keys.js", { "./motions.js": motions }), pictures });
await browser.close();

const out = values.out ?? fileURLToPath(new URL("../../../../hub/web/assets/fox/motion/", import.meta.url));
mkdirSync(out, { recursive: true });
for (const [name, { json, files }] of Object.entries(made)) {
	writeFileSync(`${out}/${name}.json`, json);
	for (const [file, data] of Object.entries(files)) writeFileSync(`${out}/${file}`, Buffer.from(data, "base64"));
}
