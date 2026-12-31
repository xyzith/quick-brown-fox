// Draws Brom Fox's first steps into her walk and her last ones out of it (FOX-311) from the pieces of her run:
//
//   node art/characters/brom-fox/steps/render.mjs start                  writes hub/web/assets/fox/start.webp
//   node art/characters/brom-fox/steps/render.mjs stop                   writes hub/web/assets/fox/stop.webp
//   node art/characters/brom-fox/steps/render.mjs start --out FILE.webp  writes the sheet somewhere else
//   node art/characters/brom-fox/steps/render.mjs start --moves          only prints how hip and feet move over the page
//   … --keys FILE.js                                                     another movement than keys.js
// --left (with any of them): the same going to the left, start-left.webp and stop-left.webp. Her head is drawn for it,
// ../walk/head-left.png: the fringe covers her right eye whichever way she looks, so a head turned over would be wrong.
// The other pieces are turned over; the shades are not, the leg and arm near the viewer stay the lighter ones.
//
// Needs the repo's own packages (npm ci) and Playwright's Chromium (.claude/skills/browser-e2e/SKILL.md).
//
// keys.js: the movement, all numbers. The pieces and rig.js, which bends them, are the run's (../run/), the walk they
// join is ../walk/gait.js.
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
const { chromium } = createRequire(import.meta.resolve("../../../../runner/package.json"))("playwright");

const { values, positionals: [name] } = parseArgs({ allowPositionals: true, options: { out: { type: "string" }, moves: { type: "boolean" }, keys: { type: "string" }, left: { type: "boolean" } } });
if (name !== "start" && name !== "stop") throw new Error("say which: start or stop");
const url = (file, type) => `data:${type};base64,${readFileSync(new URL(file, import.meta.url)).toString("base64")}`;
const parts = Object.fromEntries(["torso", "neck", "arm", "leg", "skirt", "tail"].map((n) => [n, url(`../run/${n}.png`, "image/png")]));
parts.head = url(`../walk/head${values.left ? "-left" : ""}.png`, "image/png");
const browser = await chromium.launch();
const page = await browser.newPage();
const { picture, moves } = await page.evaluate(async ({ rig, gait, keys, name, parts, left, dry }) => {
	const { RIG, load, frame, runPose, keyPose, mixPose, soles, sheet } = await import(rig);
	const { FRAMES, CELL_MS, WALK } = await import(gait);
	const { STAND, START, STOP } = await import(keys);
	const DEG = Math.PI / 180, walkAt = (k) => runPose(RIG, WALK, (((k / FRAMES) % 1) + 1) % 1);
	// A cell's upper body lies between the stand and a cell of the walk; its hip and feet are its own.
	const pose = (K) => {
		const Q = walkAt(K.walk[0]), t = K.walk[1], own = { ...STAND, ...K };
		const P = keyPose(RIG, { ...own, lean: STAND.lean + (-Q.lean / DEG - STAND.lean) * t + (K.lean ?? 0), head: STAND.head, hair: STAND.hair, tail: STAND.tail, tailTip: STAND.tailTip, arms: STAND.arms, hip: [own.hip[0] - own.at, own.hip[1]], feet: own.feet.map((f) => (f.ball ? { ...f, ball: f.ball - own.at } : [f[0] - own.at, ...f.slice(1)])) });
		const M = mixPose(P, Q, t), more = (a, b) => a + (b ?? 0);
		return { ...M, arms: M.arms.map((a, i) => a.map((v, j) => more(v, K.arms?.[i][j] * DEG || 0))), head: more(M.head, (K.head ?? 0) * DEG), hair: M.hair.map((v, i) => more(v, K.hair?.[i])), tail: M.tail - (K.tail ?? 0) * DEG, tailTip: (x) => M.tailTip(x) - (K.tailTip ?? 0) };
	};
	const cells = name === "start" ? START.cells : STOP.cells, poses = cells.map(pose);
	const walk = (from, n) => Array.from({ length: n }, (_, i) => ({ cell: `walk ${((from + i) % FRAMES) + 1}`, at: (from + i) * WALK.step, ms: CELL_MS, P: walkAt(from + i) }));
	const own = cells.map((K, i) => ({ cell: `${name} ${i + 1}`, at: K.at, ms: K.ms, P: poses[i] }));
	const all = name === "start" ? [{ cell: "stand", at: START.at, ms: 0, P: pose({ ...STAND, at: START.at, hip: [START.at + 512, STAND.hip[1]], feet: STAND.feet.map(([x, ...r]) => [x + START.at, ...r]), walk: [0, 0], lean: 0, head: 0, hair: [0, 0], tail: 0, tailTip: 0, arms: undefined }) }, ...own, ...walk(START.to, 2)] : [...walk(STOP.from - 1, 2), ...own];
	const r = (v) => Math.round(v * 10) / 10;
	const moves = all.map(({ cell, at, ms, P }) => { const [n, f] = soles(RIG, P); return { cell, at, ms, hip: r(P.hip[0] + at), "hip up": r(1008 - P.hip[1]), "near ball": r(n.ball + at), "near up": r(n.up), "far ball": r(f.ball + at), "far up": r(f.up), lean: r(-P.lean / DEG), legs: P.legs.map((l) => l.map((a) => Math.round(a / DEG)).join("/")).join("  ") }; });
	if (dry) return { moves };
	const pieces = await load(parts, left), COLS = 512;
	const drawn = poses.map((P) => { const c = new OffscreenCanvas(COLS, COLS); c.getContext("2d").putImageData(frame(pieces, RIG, P, COLS), 0, 0); return c; });
	return { moves, picture: new Uint8Array(await (await sheet(drawn, left).convertToBlob({ type: "image/webp", quality: 1 })).arrayBuffer()).toBase64() }; // quality 1 is lossless WebP
}, { rig: url("../run/rig.js", "text/javascript"), gait: url("../walk/gait.js", "text/javascript"), keys: url(values.keys ? pathToFileURL(resolve(values.keys)) : "keys.js", "text/javascript"), name, parts, left: values.left, dry: values.moves });
await browser.close();
if (values.moves) console.table(moves);
else writeFileSync(values.out ?? fileURLToPath(new URL(`../../../../hub/web/assets/fox/${name}${values.left ? "-left" : ""}.webp`, import.meta.url)), Buffer.from(picture, "base64"));
