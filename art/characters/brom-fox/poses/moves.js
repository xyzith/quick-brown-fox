// The blocked pose and the working actions (FOX-324): every frame, and which part of a picture it moves how far.
// All places are pixels of the pictures in src/ (560x800, the size of a cell), y down.
//
// A cell: from (a picture of src/), then any of
//   move:  the picture on breath/mesh.js's mesh, by one of the functions below
//   behind: pieces of src/ behind it, at a place of the cell (their centre, or root), each turned by degrees, faded, or bent by move
//   hands: hand pieces of src/ laid over it, each turned by degrees (clockwise) around its wrist
import { along, clamp, mix, smooth } from "../breath/mesh.js";

const turn = (deg, dx, dy) => { const a = (deg * Math.PI) / 180; return [dx * (Math.cos(a) - 1) - dy * Math.sin(a), dy * (Math.cos(a) - 1) + dx * Math.sin(a)]; };

/** The sigh. shoulders, head: px up; tilt: the head's nod in degrees, clockwise. Nothing below the waist moves. */
const NAPE = [282, 214], NECK = [216, 238], SHOULDERS = 258, WAIST = 344;
const sigh = (shoulders, head, tilt) => (x, y) => {
	if (y >= WAIST) return [0, 0];
	const body = -shoulders * (1 - smooth(SHOULDERS, WAIST, y)), below = smooth(...NECK, y);
	const [dx, dy] = turn(tilt, x - NAPE[0], y - NAPE[1]);
	return [mix(dx, 0, below), mix(dy - head, body, below)];
};

/** The standing tail turned around its root, the more the nearer to the tip. BESIDE: [y, x] of what lies in front of it. */
const ROOT = [205, 440], BESIDE = [[420, 180], [440, 184], [462, 184], [470, 196], [500, 202], [520, 206], [600, 204]];
const tail = (deg) => (x, y) => {
	const out = clamp((along(BESIDE, y) - x) / 14), t = clamp((y - 445 + (205 - x) * 0.4) / 170);
	return y < BESIDE[0][0] || !out || !t ? [0, 0] : turn(deg * t * t * out, x - ROOT[0], y - ROOT[1]);
};

/** The sitting tail, a piece of its own behind her: the piece, its root there, and where the root is in the cell. */
const SIT_TAILS = {
	sitl: ["tail-right", [6, 40], [342, 708]],
	"sitl-d2": ["tail-right", [6, 40], [322, 688]],
	sitr: ["tail-left", [120, 46], [152, 704]],
	"sitr-d2": ["tail-left", [120, 46], [206, 676]],
};
/** Turned around its root by degrees, the more the nearer to the tip. */
const sitTail = (name, deg) => {
	const [piece, root, at] = SIT_TAILS[name];
	const move = (x, y) => { const t = clamp((Math.hypot(x - root[0], y - root[1]) - 25) / 100); return turn(deg * t, x - root[0], y - root[1]); };
	return { piece, root, at, move: deg ? move : undefined };
};

const WRISTS = { "think-near": [266, 345], "sitl-near": [293, 655], "sitr-near": [262, 628], "sitr-far": [320, 612] };
const hands = (o) => Object.entries(o).map(([piece, deg]) => ({ piece, deg, at: WRISTS[piece] }));

/** File name (without .webp) -> how it is made. */
export const CELLS = {
	blocked: { from: "blocked" },
	"blocked-sigh-1": { from: "blocked", move: sigh(3, 0, 0) },
	"blocked-sigh-2": { from: "blocked", move: sigh(6, 2, -0.6) },
	"blocked-sigh-3": { from: "blocked", move: sigh(8, 4, -1) },
	"blocked-sigh-4": { from: "blocked-closed", move: sigh(3, 2, 0) },
	"blocked-sigh-5": { from: "blocked-closed", move: sigh(-4, -5, 2) },
	"blocked-hips-1": { from: "s-hips", move: sigh(7, 8, -2) },
	"blocked-hips-2": { from: "s-hips", move: sigh(4, 4, -1) },
	"blocked-hips-3": { from: "s-hips" },
	"blocked-hips-4": { from: "s-hips", move: sigh(-3, -4, 1) },
	"blocked-hips-5": { from: "s-hips", move: sigh(-4, -6, 1.5) },

	"working-think": { from: "think" },
	"working-think-tail-1": { from: "think", move: tail(1.5) },
	"working-think-tail-2": { from: "think", move: tail(4) },
	"working-think-tail-3": { from: "think", move: tail(6.5) },
	"working-think-tail-4": { from: "think", move: tail(8) },
	"working-think-half": { from: "think-half" },
	"working-think-type-1": { from: "think-type-bg", hands: hands({ "think-near": 0 }) },
	"working-think-type-2": { from: "think-type-bg", hands: hands({ "think-near": -3 }) },
	"working-think-type-3": { from: "think-type-bg", hands: hands({ "think-near": -6 }) },

	"working-papers": { from: "papers-read" },
	"working-papers-1": { from: "papers-over" },
	"working-papers-2": { from: "papers-high" },
	"working-papers-3": { from: "papers-high-empty", behind: [{ piece: "sheet-1", at: [384, 176], deg: 12 }] },
	"working-papers-4": { from: "papers-back-empty", behind: [{ piece: "sheet-1", at: [408, 138], deg: 24 }] },
	"working-papers-5": { from: "papers-read", behind: [{ piece: "sheet-2", at: [436, 112], deg: 8 }] },
	"working-papers-6": { from: "papers-read", behind: [{ piece: "sheet-2", at: [460, 98], deg: 28, alpha: 0.85 }] },
	"working-papers-7": { from: "papers-read", behind: [{ piece: "sheet-3", at: [474, 80], deg: 10, alpha: 0.6 }] },
	"working-papers-8": { from: "papers-read", behind: [{ piece: "sheet-3", at: [484, 64], deg: 26, alpha: 0.3 }] },

	"working-sitl": { from: "sitl-bg", hands: hands({ "sitl-near": 0 }), behind: [sitTail("sitl", 0)] },
	"working-sitl-type-1": { from: "sitl-bg", hands: hands({ "sitl-near": 3.5 }), behind: [sitTail("sitl", 0)] },
	"working-sitl-type-2": { from: "sitl-bg", hands: hands({ "sitl-near": 7 }), behind: [sitTail("sitl", 0)] },
	"working-sitl-tail-1": { from: "sitl-bg", hands: hands({ "sitl-near": 0 }), behind: [sitTail("sitl", -3)] },
	"working-sitl-tail-2": { from: "sitl-bg", hands: hands({ "sitl-near": 0 }), behind: [sitTail("sitl", -7)] },
	"working-sitl-tail-3": { from: "sitl-bg", hands: hands({ "sitl-near": 0 }), behind: [sitTail("sitl", -9.5)] },
	"working-sitl-down-1": { from: "sitl-d1" },
	"working-sitl-down-2": { from: "sitl-d2", behind: [sitTail("sitl-d2", 0)] },

	"working-sitr": { from: "sitr-bg", hands: hands({ "sitr-far": 0, "sitr-near": 0 }), behind: [sitTail("sitr", 0)] },
	"working-sitr-type-1": { from: "sitr-bg", hands: hands({ "sitr-far": 0, "sitr-near": -6 }), behind: [sitTail("sitr", 0)] },
	"working-sitr-type-2": { from: "sitr-bg", hands: hands({ "sitr-far": -7, "sitr-near": 0 }), behind: [sitTail("sitr", 0)] },
	"working-sitr-tail-1": { from: "sitr-bg", hands: hands({ "sitr-far": 0, "sitr-near": 0 }), behind: [sitTail("sitr", 3)] },
	"working-sitr-tail-2": { from: "sitr-bg", hands: hands({ "sitr-far": 0, "sitr-near": 0 }), behind: [sitTail("sitr", 7)] },
	"working-sitr-tail-3": { from: "sitr-bg", hands: hands({ "sitr-far": 0, "sitr-near": 0 }), behind: [sitTail("sitr", 9.5)] },
	"working-sitr-down-1": { from: "sitr-d1" },
	"working-sitr-down-2": { from: "sitr-d2", behind: [sitTail("sitr-d2", 0)] },
};
