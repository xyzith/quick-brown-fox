// Bends Brom Fox's done pose into a deep breath (FOX-310): one picture on a mesh, no pieces.
//
//   node art/characters/brom-fox/breath/render.mjs             writes hub/web/assets/fox/done-breath-1.webp and on
//   node art/characters/brom-fox/breath/render.mjs --out DIR   writes them somewhere else
//   … --keys FILE.js                                           another movement than keys.js
//
// Needs the repo's own packages (npm ci) and Playwright's Chromium (.claude/skills/browser-e2e/SKILL.md).
//
// keys.js: the movement, all numbers. mesh.js: which part of the picture follows which number. The first cell is
// done.webp itself and is not written. When the number of cells or their times change, change them in
// hub/web/src/mascot-pose.ts (BREATH_MS) too. When done.webp is drawn anew, measure the lines in mesh.js again.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
const { chromium } = createRequire(import.meta.resolve("../../../../runner/package.json"))("playwright");

const { values } = parseArgs({ options: { out: { type: "string" }, keys: { type: "string" } } });
const url = (file, type) => `data:${type};base64,${readFileSync(new URL(file, import.meta.url)).toString("base64")}`;
const browser = await chromium.launch();
const page = await browser.newPage();
const cells = await page.evaluate(async ({ mesh, keys, done }) => {
	const { bend } = await import(mesh);
	const { BREATH } = await import(keys);
	const img = new Image(); img.src = done; await img.decode();
	const canvas = new OffscreenCanvas(img.width, img.height), g = canvas.getContext("2d", { willReadFrequently: true });
	g.drawImage(img, 0, 0);
	const picture = g.getImageData(0, 0, img.width, img.height), cells = [];
	for (const k of BREATH.slice(1)) {
		g.putImageData(bend(picture, k), 0, 0);
		cells.push(new Uint8Array(await (await canvas.convertToBlob({ type: "image/webp", quality: 1 })).arrayBuffer()).toBase64()); // quality 1 is lossless WebP
	}
	return cells;
}, { mesh: url("mesh.js", "text/javascript"), keys: url(values.keys ? pathToFileURL(resolve(values.keys)) : "keys.js", "text/javascript"), done: url("../../../../hub/web/assets/fox/done.webp", "image/webp") });
await browser.close();
const out = values.out ?? fileURLToPath(new URL("../../../../hub/web/assets/fox/", import.meta.url));
mkdirSync(out, { recursive: true });
for (const [i, cell] of cells.entries()) writeFileSync(`${out}/done-breath-${i + 1}.webp`, Buffer.from(cell, "base64"));
