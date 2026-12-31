// Draws Brom Fox's braking to a stand from the pieces of her run (FOX-308):
//
//   node art/characters/brom-fox/brake/render.mjs                  writes hub/web/assets/fox/brake.webp
//   node art/characters/brom-fox/brake/render.mjs --out FILE.webp  writes the sheet somewhere else
//   node art/characters/brom-fox/brake/render.mjs --cells DIR      a preview: the last cells of the run, the brake
//                                                                  and the working pose (working*.webp) on one ground, a PNG per
//                                                                  cell, and how far head, hip and feet move
//   … --keys FILE.js                                               another movement than keys.js
// --left (with any of them): the same going to the left, brake-left.webp. Her head is drawn for it, ../walk/head-left.png:
// the fringe covers her right eye whichever way she looks, so a head turned over would be wrong. The other pieces are
// turned over; the shades are not, the leg and arm near the viewer stay the lighter ones.
//
// Needs the repo's own packages (npm ci) and Playwright's Chromium (.claude/skills/browser-e2e/SKILL.md).
//
// keys.js: the movement, all numbers. The pieces and rig.js, which bends them, are the run's (../run/), and so is how much
// is smeared (blur in its gait.js); in the cells in which she stands only the tail is, in the
// last one nothing. The open hand is the walk's. When the number of cells, their times or `at` change, change them in hub/web/src/mascot-moves.ts (BRAKE) too.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
const { chromium } = createRequire(import.meta.resolve("../../../../runner/package.json"))("playwright");

const { values } = parseArgs({ options: { out: { type: "string" }, cells: { type: "string" }, keys: { type: "string" }, left: { type: "boolean" } } });
const url = (file, type) => `data:${type};base64,${readFileSync(new URL(file, import.meta.url)).toString("base64")}`;
const parts = Object.fromEntries(["torso", "neck", "arm", "leg", "skirt", "tail"].map((n) => [n, url(`../run/${n}.png`, "image/png")]));
parts.armOpen = url("../walk/arm-open.png", "image/png");
parts.head = url(`../walk/head${values.left ? "-left" : ""}.png`, "image/png");
const working = values.left ? [] : ["working", "working-type-1", "working-type-2", "working-type-3"].map((n) => url(`${n}.webp`, "image/webp"));
const browser = await chromium.launch();
const page = await browser.newPage();
const { picture, cells, moves } = await page.evaluate(async ({ rig, gait, keys, parts, working, left }) => {
	const { RIG, load, frame, runPose, keyPose, blurFrom, dragged, sheet } = await import(rig);
	const { FRAMES, CYCLE_MS, RUN } = await import(gait);
	const { BRAKE: MOVING, STAND, STAND_MS, TAIL, SKIRT } = await import(keys);
	let time = 0;
	const BRAKE = [...MOVING, ...STAND_MS.map((ms) => ({ ...STAND, ms }))].map((k, i, all) => {
		const tail = i === all.length - 1 ? TAIL.rest : dragged(TAIL, time + (k.ms - 50) / 2);
		time += k.ms;
		return { ...k, tail };
	});
	const pieces = await load(parts, left);
	const base64 = async (canvas, type) => new Uint8Array(await (await canvas.convertToBlob({ type, quality: 1 })).arrayBuffer()).toBase64();
	const COLS = 512;
	const draw = (pose) => { const c = new OffscreenCanvas(COLS, COLS); c.getContext("2d").putImageData(frame(pieces, RIG, pose, COLS), 0, 0); return c; };
	const poses = BRAKE.map((k) => keyPose(RIG, { ...SKIRT, ...k, hip: [k.hip[0] - k.at, k.hip[1]], feet: k.feet.map(([x, ...rest]) => [x - k.at, ...rest]) }));
	// Each cell is smeared for as long as a cell of the run is: a smaller part of the way in a cell that shows longer.
	const cellMs = CYCLE_MS / FRAMES, before = [{ pose: runPose(RIG, { ...RUN, blur: 0 }, (FRAMES - 1) / FRAMES), ms: cellMs }, ...BRAKE.map((k, i) => ({ pose: poses[i], ms: k.ms }))];
	// Where she stands only the tail is smeared.
	const drawn = poses.map((P, i) => draw(i === poses.length - 1 ? P : blurFrom(i < MOVING.length ? before[i].pose : { ...P, tail: before[i].pose.tail }, P, (RUN.blur * cellMs) / before[i].ms, BRAKE[i].feet.map(([, , lift]) => lift > 0))));

	// The preview: 256 px to a cell, as wide as the last six run cells need.
	const lead = 6, start = BRAKE[0].at - BRAKE[0].from, scenes = [];
	const run = Array.from({ length: lead }, (_, i) => { const k = FRAMES - lead + i; return { pose: runPose(RIG, RUN, k / FRAMES), at: start - (lead - 1 - i) * RUN.step, ms: CYCLE_MS / FRAMES }; });
	const edge = Math.round(-run[0].at / 4) + 4, wide = edge + 256 + 20, high = 272;
	const scene = async (img, at, ms, w = 256, h = 256) => {
		const c = new OffscreenCanvas(wide, high), g = c.getContext("2d");
		g.fillStyle = "#3c3e42"; g.fillRect(0, 0, wide, high);
		g.fillStyle = "#a66635"; g.fillRect(0, high - 3, wide, 1);
		for (let x = 10; x < wide; x += 46) g.fillRect(x, high - 7, 2, 7);
		g.imageSmoothingQuality = "high";
		g.drawImage(img, edge + at / 4 + (256 - w) / 2, high - h, w, h);
		scenes.push([await base64(sheet([c], left), "image/png"), ms]);
	};
	for (const r of run) await scene(draw(r.pose), r.at, r.ms);
	for (const [i, k] of BRAKE.entries()) await scene(drawn[i], k.at, k.ms);
	for (const src of working) { const img = new Image(); img.src = src; await img.decode(); await scene(img, 0, 120, 256 / 1.38, (256 / 1.38) * (800 / 560)); }

	const round = Math.round, deg = (a) => round((a * 180) / Math.PI);
	const moves = [...run.map((r) => ({ cell: "run", at: r.at, ms: r.ms, pose: r.pose })), ...BRAKE.map((k, i) => ({ cell: `brake ${i + 1}`, at: k.at, ms: k.ms, pose: poses[i] }))].map(({ cell, at, ms, pose: P }) => {
		const T = RIG.torso, long = P.long, up = (T.hip[1] - T.neck[1]) * T.s * long, across = ((T.neck[0] - T.hip[0]) * T.s) / long;
		const neck = [P.hip[0] + across * Math.cos(P.lean) - up * Math.sin(P.lean), P.hip[1] - across * Math.sin(P.lean) - up * Math.cos(P.lean)];
		return { cell, at, ms, hip: round(P.hip[0] + at), hipUp: round(1008 - P.hip[1]), neck: round(neck[0] + at), neckUp: round(1008 - neck[1]), lean: -deg(P.lean), legs: P.legs.map((l) => l.map(deg).join("/")).join("  "), arms: P.arms.map((l) => l.map(deg).join("/")).join("  ") };
	});
	return { picture: await base64(sheet(drawn, left), "image/webp"), cells: scenes, moves }; // quality 1 is lossless WebP
}, { rig: url("../run/rig.js", "text/javascript"), gait: url("../run/gait.js", "text/javascript"), keys: url(values.keys ? pathToFileURL(resolve(values.keys)) : "keys.js", "text/javascript"), parts, working, left: values.left });
await browser.close();
if (values.cells) {
	mkdirSync(values.cells, { recursive: true });
	for (const [i, [cell, ms]] of cells.entries()) writeFileSync(`${values.cells}/${String(i + 1).padStart(2, "0")}-${ms}ms.png`, Buffer.from(cell, "base64"));
	console.table(moves);
}
if (values.out || !values.cells) writeFileSync(values.out ?? fileURLToPath(new URL(`../../../../hub/web/assets/fox/brake${values.left ? "-left" : ""}.webp`, import.meta.url)), Buffer.from(picture, "base64"));
