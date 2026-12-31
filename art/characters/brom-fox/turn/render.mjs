// Draws Brom Fox turning on the spot, her front passing the viewer (FOX-311):
//
//   node art/characters/brom-fox/turn/render.mjs                  writes hub/web/assets/fox/turn-left.webp (she stands
//                                                                 looking right, then left)
//   node art/characters/brom-fox/turn/render.mjs --right          turn-right.webp: the same keys the other way round
//   node art/characters/brom-fox/turn/render.mjs --out FILE.webp  writes the sheet somewhere else
//   … --keys FILE.js                                              another movement than keys.js
//
// Needs the repo's own packages (npm ci) and Playwright's Chromium (.claude/skills/browser-e2e/SKILL.md).
//
// keys.js: the movement, all numbers. front.png and quarter.png: her whole body without head and tail, from the front
// and half from it (looking right; turned over for the left). head-front.png, head-quarter-left.png and the run's
// ../run/head.png: heads for them, none of them turned over, because the fringe covers her right eye on every side. The
// stand at the end, the tail and rig.js are those of the other movements (../run/, ../steps/keys.js).
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
const { chromium } = createRequire(import.meta.resolve("../../../../runner/package.json"))("playwright");

const { values } = parseArgs({ options: { out: { type: "string" }, keys: { type: "string" }, right: { type: "boolean" } } });
const url = (file, type) => `data:${type};base64,${readFileSync(new URL(file, import.meta.url)).toString("base64")}`;
const png = (files) => Object.fromEntries(Object.entries(files).map(([n, f]) => [n, url(f, "image/png")]));
const body = png({ torso: "../run/torso.png", neck: "../run/neck.png", arm: "../run/arm.png", armOpen: "../walk/arm-open.png", leg: "../run/leg.png", skirt: "../run/skirt.png", tail: "../run/tail.png", front: "front.png", quarter: "quarter.png" });
// By the side she looks to in the cell. One that looks left is drawn looking right, with its head turned over, and the
// finished cell is turned over: so all angles count forward and up, as in the other movements.
const heads = { right: png({ headStand: "../walk/head.png", headQuarter: "../run/head.png", headFront: "head-front.png", headLeft: "head-quarter-left.png" }), left: png({ headStand: "../walk/head-left.png", headQuarter: "head-quarter-left.png", headFront: "head-front.png" }) };
const browser = await chromium.launch();
const page = await browser.newPage();
const picture = await page.evaluate(async ({ rig, steps, keys, body, heads, right }) => {
	const { RIG, load, frame, keyPose, tailOf, sheet } = await import(rig);
	const { STAND } = await import(steps);
	const { TURN, FIGURE } = await import(keys);
	const COLS = 512, DEG = Math.PI / 180, lerp = (a, b, t) => a + (b - a) * t;
	const T = { right: await load({ ...body, ...heads.right }), left: await load({ ...body, ...heads.left }, true) };
	const stand = (sink = 0) => keyPose(RIG, { ...STAND, hip: [STAND.hip[0], STAND.hip[1] - sink] });
	// Everything that swings, seen from the side she started on: forward there is backward on the other one.
	const swings = (K) => ({ hair: K.hair ?? [0, 0], tail: K.tail ?? STAND.tail, wide: K.tailWide ?? [1, 1] });
	const posed = (K, S) => ({ ...stand(K.sink), head: (K.head ?? STAND.head) * DEG, hair: S.hair, tail: tailOf(S.tail), tailWide: (t) => lerp(...S.wide, t), hairSide: { front: frontHair, quarter: quarterHair }[K.view], tailAt: K.view === "stand" ? undefined : [512 - (K.view === "front" ? 0 : 20), 1008 - 548 + (K.sink ?? 0)], figure: K.view === "stand" ? undefined : { piece: K.view, at: 512, high: FIGURE.high[K.view] - (K.sink ?? 0), head: FIGURE.head - (K.sink ?? 0), wide: FIGURE.wide[K.view] } });
	/** From the front the hair moves on both sides of the face, up to its outer locks. */
	const frontHair = (x) => { const t = Math.min(1, Math.max(0, (Math.abs(x - 290) - 130) / 110)); return t * t * (3 - 2 * t); };
	/** Half from the front: the face, up to its jaw line, stays as drawn. */
	const quarterHair = (x, y) => { const jaw = 500 - Math.max(0, y - 455) * 1.05, at = x > jaw ? (x - jaw) / 130 : (250 - x) / 250, t = Math.min(1, Math.max(0, at)); return (x > jaw ? 1 : 0.6) * t * t * (3 - 2 * t); };
	const cells = TURN.map((K, i) => {
		const S = swings(K), P = posed(K, S); if (!K.blur) return P;
		// Smeared from where hair and tail were: from[…] says it in this cell's own terms, as the side may have changed.
		const B = { ...S, ...K.from, wide: K.from.tailWide ?? S.wide };
		const mix = (t) => Object.fromEntries(["hair", "tail", "wide"].map((n) => [n, S[n].map((v, j) => lerp(v, B[n][j], t))]));
		return { ...P, blur: { long: K.blur, legs: [0, 0], head: K.blur, at: (t) => posed(K, mix(t)) } };
	});
	const drawn = cells.map((P, i) => {
		const K = TURN[i], left = (K.side === "left") !== !!right, looks = K.looks ?? K.view;
		// A front cell is never turned over: what swings changes sides by itself, and a head that looks aside has its own.
		const head = `head${K.view === "front" && looks === "quarter" && left ? "Left" : looks[0].toUpperCase() + looks.slice(1)}`;
		const front = K.view === "front", over = !front && left, turned = front && right;
		const flip = (Q) => (turned ? { ...Q, hair: [-Q.hair[0], Q.hair[1]], tailWide: (t) => -Q.tailWide(t), tail: (t) => -Q.tail(t) } : Q);
		const Q = { ...flip(P), blur: P.blur && { ...P.blur, at: (t) => flip(P.blur.at(t)) } }, side = T[over ? "left" : "right"];
		const c = new OffscreenCanvas(COLS, COLS); c.getContext("2d").putImageData(frame({ ...side, head: side[head] }, RIG, Q, COLS), 0, 0);
		return over ? sheet([c], true) : c;
	});
	return new Uint8Array(await (await sheet(drawn).convertToBlob({ type: "image/webp", quality: 1 })).arrayBuffer()).toBase64(); // quality 1 is lossless WebP
}, { rig: url("../run/rig.js", "text/javascript"), steps: url("../steps/keys.js", "text/javascript"), keys: url(values.keys ? pathToFileURL(resolve(values.keys)) : "keys.js", "text/javascript"), body, heads, right: values.right });
await browser.close();
writeFileSync(values.out ?? fileURLToPath(new URL(`../../../../hub/web/assets/fox/turn-${values.right ? "right" : "left"}.webp`, import.meta.url)), Buffer.from(picture, "base64"));
