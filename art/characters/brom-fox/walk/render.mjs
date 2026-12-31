// Draws Brom Fox's walk from the pieces of her run (FOX-309):
//
//   node art/characters/brom-fox/walk/render.mjs                  writes hub/web/assets/fox/walk.webp
//   node art/characters/brom-fox/walk/render.mjs --out FILE.webp  writes the sheet somewhere else
//   node art/characters/brom-fox/walk/render.mjs --cells DIR      a preview: a PNG per cell, two cycles in which she
//                                                                 crosses a ground that keeps still (what leaves on
//                                                                 the right comes in on the left), all cells laid out
//                                                                 as far apart as she walks (trail.png: a foot on the
//                                                                 ground must lie on itself), and the measured feet
//   … --gait FILE.js                                              another movement than gait.js
// --left (with any of them): the same going to the left, walk-left.webp. Her head is drawn for it, ../walk/head-left.png:
// the fringe covers her right eye whichever way she looks, so a head turned over would be wrong. The other pieces are
// turned over; the shades are not, the leg and arm near the viewer stay the lighter ones.
//
// Needs the repo's own packages (npm ci) and Playwright's Chromium (.claude/skills/browser-e2e/SKILL.md).
//
// gait.js: the movement, all numbers. head.png: her head from the side, a sliver of the far eye still showing; as high as
// ../run/head.png and in a picture of the same size, so its joint in rig.js holds for it too. arm-open.png: the arm with
// a relaxed open hand, as large as the run's with its fist. The other pieces and rig.js, which bends them, are the run's (../run/).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
const { chromium } = createRequire(import.meta.resolve("../../../../runner/package.json"))("playwright");

const { values } = parseArgs({ options: { out: { type: "string" }, cells: { type: "string" }, gait: { type: "string" }, left: { type: "boolean" } } });
const url = (file, type) => `data:${type};base64,${readFileSync(new URL(file, import.meta.url)).toString("base64")}`;
const parts = Object.fromEntries(["torso", "neck", "arm", "leg", "skirt", "tail"].map((n) => [n, url(`../run/${n}.png`, "image/png")]));
parts.armOpen = url("arm-open.png", "image/png");
parts.head = url(`head${values.left ? "-left" : ""}.png`, "image/png");
const browser = await chromium.launch();
const page = await browser.newPage();
const { picture, cells, trail, feet, ms } = await page.evaluate(async ({ rig, gait, parts, left }) => {
	const { RIG, load, frame, runPose, soles, sheet } = await import(rig);
	const { FRAMES, CELL_MS, WALK } = await import(gait);
	const pieces = await load(parts, left);
	const base64 = async (canvas, type) => new Uint8Array(await (await canvas.convertToBlob({ type, quality: 1 })).arrayBuffer()).toBase64();
	const COLS = 512, px = WALK.step / 4; // of a cell in walk.webp; the preview's are 256
	const poses = Array.from({ length: FRAMES }, (_, k) => runPose(RIG, WALK, k / FRAMES));
	const drawn = poses.map((pose) => { const c = new OffscreenCanvas(COLS, COLS); c.getContext("2d").putImageData(frame(pieces, RIG, pose, COLS), 0, 0); return c; });

	const ground = (wide) => {
		const c = new OffscreenCanvas(wide, 272), g = c.getContext("2d");
		g.fillStyle = "#3c3e42"; g.fillRect(0, 0, wide, 272);
		g.fillStyle = "#a66635"; g.fillRect(0, 269, wide, 1);
		const marks = Math.round(wide / 46);
		for (let i = 0; i < marks; i++) g.fillRect(Math.round((i * wide) / marks), 265, 2, 7);
		g.imageSmoothingQuality = "high";
		return [c, g];
	};
	const cells = [], way = 2 * FRAMES * px;
	for (let k = 0; k < 2 * FRAMES; k++) {
		const [c, g] = ground(Math.round(way));
		for (const lap of [-1, 0, 1]) g.drawImage(drawn[k % FRAMES], k * px + lap * way, 16, 256, 256);
		cells.push(await base64(sheet([c], left), "image/png"));
	}
	const [trail, g] = ground(Math.round(FRAMES * px + 256));
	g.globalAlpha = 0.5;
	drawn.forEach((c, k) => { g.drawImage(c, k * px, 16, 256, 256); });

	// Per cell and leg, in 256 px: how high the sole's lowest point is, and where the ball is on the ground she walks over.
	const r = (v) => Math.round(v * 100) / 100;
	const feet = poses.map((P, k) => {
		const [near, far] = soles(RIG, P).map(({ up, ball, heel }) => ({ up: r(up / 4), ball: r(ball / 4 + k * px), heel: r(heel / 4 + k * px) }));
		return { cell: k + 1, "near up": near.up, "near ball": near.ball, "near heel": near.heel, "far up": far.up, "far ball": far.ball, "far heel": far.heel, hip: r((1008 - P.hip[1]) / 4), legs: P.legs.map((l) => l.map((a) => Math.round((a * 180) / Math.PI)).join("/")).join("  ") };
	});
	return { picture: await base64(sheet(drawn, left), "image/webp"), cells, trail: await base64(sheet([trail], left), "image/png"), feet, ms: CELL_MS }; // quality 1 is lossless WebP
}, { rig: url("../run/rig.js", "text/javascript"), gait: url(values.gait ? pathToFileURL(resolve(values.gait)) : "gait.js", "text/javascript"), parts, left: values.left });
await browser.close();
if (values.cells) {
	mkdirSync(values.cells, { recursive: true });
	for (const [i, cell] of cells.entries()) writeFileSync(`${values.cells}/${String(i + 1).padStart(2, "0")}-${ms}ms.png`, Buffer.from(cell, "base64"));
	writeFileSync(`${values.cells}/trail.png`, Buffer.from(trail, "base64"));
	console.table(feet);
}
if (values.out || !values.cells) writeFileSync(values.out ?? fileURLToPath(new URL(`../../../../hub/web/assets/fox/walk${values.left ? "-left" : ""}.webp`, import.meta.url)), Buffer.from(picture, "base64"));
