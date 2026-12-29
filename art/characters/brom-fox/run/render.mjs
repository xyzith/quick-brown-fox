// Draws Brom Fox's run from her pieces (FOX-294):
//
//   node art/characters/brom-fox/run/render.mjs                  writes hub/web/assets/fox/run.webp
//   node art/characters/brom-fox/run/render.mjs --out FILE.webp  writes the sheet somewhere else
//   node art/characters/brom-fox/run/render.mjs --cells DIR      a preview: one PNG per frame, on a ground whose
//                                                                marks move back as fast as she runs
//
// Needs the repo's own packages (npm ci) and Playwright's Chromium (.claude/skills/browser-e2e/SKILL.md).
//
// In this folder: head, torso, arm, leg, skirt, tail .png: the pieces; both arms and both legs use the same one.
// rig.js: the joints and how the pieces bend. gait.js: the movement, all numbers. cut.mjs: turns a drawing into
// a piece. To change the movement edit gait.js, look at --cells, then write run.webp. When step, FRAMES or
// CYCLE_MS change, change them in hub/web/src/mascot.ts and .mascot-run in app.css too.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
const { chromium } = createRequire(import.meta.resolve("../../../../runner/package.json"))("playwright");

const { values } = parseArgs({ options: { out: { type: "string" }, cells: { type: "string" } } });
const url = (file, type) => `data:${type};base64,${readFileSync(new URL(file, import.meta.url)).toString("base64")}`;
const parts = Object.fromEntries(["head", "torso", "arm", "leg", "skirt", "tail"].map((n) => [n, url(`${n}.png`, "image/png")]));
const browser = await chromium.launch();
const page = await browser.newPage();
const { sheet, cells } = await page.evaluate(async ({ rig, gait, parts }) => {
	const { RIG, load, frame, runPose } = await import(rig);
	const { FRAMES, RUN } = await import(gait);
	const pieces = await load(parts);
	const base64 = async (canvas, type) => new Uint8Array(await (await canvas.convertToBlob({ type, quality: 1 })).arrayBuffer()).toBase64();
	const COLS = 512; // of a frame in run.webp; the preview's stay 256
	const sheet = new OffscreenCanvas(FRAMES * COLS, COLS), cells = [];
	for (let k = 0; k < FRAMES; k++) {
		sheet.getContext("2d").putImageData(frame(pieces, RIG, runPose(RIG, RUN, k / FRAMES), COLS), k * COLS, 0);
		const cell = new OffscreenCanvas(256, 256), g = cell.getContext("2d");
		g.fillStyle = "#3c3e42"; g.fillRect(0, 0, 256, 256);
		g.fillStyle = "#a66635"; g.fillRect(0, 253, 256, 1);
		// The marks' gap divides one cycle's way, so the preview loops without a jump.
		const px = RUN.step / 4, gap = (px * FRAMES) / Math.round((px * FRAMES) / 46);
		for (let x = ((20 - k * px) % gap) - gap; x < 256; x += gap) g.fillRect(x, 248, 3, 8);
		g.drawImage(sheet, -k * 256, 0, FRAMES * 256, 256);
		cells.push(await base64(cell, "image/png"));
	}
	return { sheet: await base64(sheet, "image/webp"), cells }; // quality 1 is lossless WebP
}, { rig: url("rig.js", "text/javascript"), gait: url("gait.js", "text/javascript"), parts });
await browser.close();
if (values.cells) {
	mkdirSync(values.cells, { recursive: true });
	for (const [i, cell] of cells.entries()) writeFileSync(`${values.cells}/run-${String(i + 1).padStart(2, "0")}.png`, Buffer.from(cell, "base64"));
} else writeFileSync(values.out ?? fileURLToPath(new URL("../../../../hub/web/assets/fox/run.webp", import.meta.url)), Buffer.from(sheet, "base64"));
