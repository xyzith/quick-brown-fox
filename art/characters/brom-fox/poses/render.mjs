// Writes Brom Fox's blocked pose and working actions (FOX-324): each cell is a picture of src/, some of them bent on
// breath/mesh.js's mesh or with a hand piece turned over them.
//
//   node art/characters/brom-fox/poses/render.mjs             writes the cells to hub/web/assets/fox/
//   node art/characters/brom-fox/poses/render.mjs --out DIR   writes them somewhere else
//
// Needs the repo's own packages (npm ci) and Playwright's Chromium (.claude/skills/browser-e2e/SKILL.md).
//
// moves.js: the cells and their movement. How long each one shows is in hub/web/src/mascot-pose.ts. A picture of src/
// that is drawn anew needs its places in moves.js measured again.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
const { chromium } = createRequire(import.meta.resolve("../../../../runner/package.json"))("playwright");

const { values } = parseArgs({ options: { out: { type: "string" } } });
const read = (file) => readFileSync(new URL(file, import.meta.url));
const js = (text) => `data:text/javascript;base64,${Buffer.from(text).toString("base64")}`;
const mesh = js(read("../breath/mesh.js"));
const pictures = Object.fromEntries(readdirSync(new URL("src/", import.meta.url)).map((f) => [f.replace(/\.\w+$/, ""), `data:image/webp;base64,${read(`src/${f}`).toString("base64")}`]));
const browser = await chromium.launch();
const page = await browser.newPage();
const cells = await page.evaluate(async ({ mesh, moves, pictures }) => {
	const { warp } = await import(mesh);
	const { CELLS } = await import(moves);
	const load = async (name) => { const img = new Image(); img.src = pictures[name]; await img.decode(); return img; };
	const cells = {};
	for (const [name, { from, move, hands = [], behind = [] }] of Object.entries(CELLS)) {
		const img = await load(from), canvas = new OffscreenCanvas(img.width, img.height), g = canvas.getContext("2d", { willReadFrequently: true });
		g.drawImage(img, 0, 0);
		if (move) g.putImageData(warp(g.getImageData(0, 0, img.width, img.height), move), 0, 0);
		g.globalCompositeOperation = "destination-over";
		for (const { piece, at: [x, y], root, move: bend, deg = 0, alpha = 1 } of behind) {
			// Room around the piece, so that a bent tip is not cut off.
			const p = await load(piece), room = 40, c = new OffscreenCanvas(p.width + 2 * room, p.height + 2 * room), k = c.getContext("2d", { willReadFrequently: true });
			const [rx, ry] = root ?? [p.width / 2, p.height / 2];
			k.drawImage(p, room, room);
			if (bend) k.putImageData(warp(k.getImageData(0, 0, c.width, c.height), (px, py) => bend(px - room, py - room)), 0, 0);
			g.setTransform(1, 0, 0, 1, x, y); g.rotate((deg * Math.PI) / 180); g.globalAlpha = alpha;
			g.drawImage(c, -rx - room, -ry - room);
		}
		g.globalCompositeOperation = "source-over"; g.globalAlpha = 1;
		for (const { piece, deg, at: [x, y] } of hands) {
			g.setTransform(1, 0, 0, 1, x, y); g.rotate((deg * Math.PI) / 180);
			g.drawImage(await load(piece), -x, -y);
		}
		cells[name] = new Uint8Array(await (await canvas.convertToBlob({ type: "image/webp", quality: 1 })).arrayBuffer()).toBase64(); // quality 1 is lossless WebP
	}
	return cells;
}, { mesh, moves: js(read("moves.js").toString().replace("../breath/mesh.js", mesh)), pictures });
await browser.close();
const out = values.out ?? fileURLToPath(new URL("../../../../hub/web/assets/fox/", import.meta.url));
mkdirSync(out, { recursive: true });
for (const [name, cell] of Object.entries(cells)) writeFileSync(`${out}/${name}.webp`, Buffer.from(cell, "base64"));
