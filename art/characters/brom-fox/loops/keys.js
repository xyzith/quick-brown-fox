// The numbers of the three loops; motions.js says what is made of them. ms are the time of one step; rib: px the chest
// alone goes up as she breathes; tail: deg at its tip, lag: how much later than its root (radians); blinks: the steps in
// which her eyes close.
import { asking, idle, working } from "./motions.js";

/**
 * Three breaths of 16 steps, then the stretch. Its lines: arms near and far as [upper, fore, right, up, away] (parts.js, band),
 * head: 1 half, 2 the yawning one; body: parts.js, body; behind: the hand is still behind her back.
 */
const IDLE = { ms: 220, rib: 8, tail: { deg: 11, lag: 3.2 }, blinks: [[5], [], [3, 5]], stretch: [
	{ ms: 120, behind: true, near: [3, 1, 0, 9, 1], far: [3, -34, -5, 0] },
	{ ms: 80, behind: true, near: [3, 1, 0, 9, 1], far: [3, -34, -5, 0], body: { tilt: 0 } },
	{ ms: 80, behind: true, near: [9, 12, 0, 6, 0.5], far: [8, -20, -3, 0], body: { tilt: -0.4 } },
	{ ms: 80, near: [15, 5], far: [13, -8], body: { tilt: -0.8, chest: 1 } },
	{ ms: 80, near: [27, 30], far: [26, 14], body: { tilt: -2.2, chest: 1, head: 1 } },
	{ ms: 80, near: [40, 64], far: [46, 50], body: { tilt: -3.8, chest: 2, head: 1 } },
	{ ms: 80, near: [52, 98], far: [64, 98], body: { tilt: -5.2, chest: 2, head: 2 } },
	{ ms: 80, near: [63, 132], far: [82, 146], body: { tilt: -6.5, chest: 3, head: 2 } },
	{ ms: 100, near: [80, 164, 1, 2], far: [100, 194], head: 1, body: { lean: 2, chest: 3, head: 3 } },
	{ ms: 100, near: [102, 178, 3, 3], far: [120, 236], head: 1, body: { lean: 7, chest: 3, head: 3, tilt: 2.8 } },
	{ ms: 100, near: [136, 172, 8, 5], far: [138, 250, 3, 0], head: 1, body: { lean: 9, chest: 3, head: 3, tilt: 3 } },
	{ ms: 110, near: [155, 162, 15, 5], far: [150, 262, 4, 2], head: 2, body: { chest: 4, head: -1, lean: 9, tilt: -2 } },
	{ ms: 300, near: [157, 159, 16, 5], far: [155, 268, 4, 4], head: 2, body: { chest: 5, head: 1, lean: 9, tilt: -1 } },
	{ ms: 420, near: [159, 158, 16, 7], far: [157, 270, 4, 6], head: 2, body: { chest: 7, head: 3, lean: 9 } },
	{ ms: 420, near: [158, 158, 16, 6], far: [156, 269, 4, 5], head: 2, body: { chest: 6, head: 2, lean: 9 } },
	{ ms: 260, near: [155, 162, 15, 5], far: [150, 262, 4, 2], head: 1, as: "yawn-head", body: { chest: 4, head: -1, lean: 9, tilt: -2 } },
	{ ms: 100, near: [136, 172, 8, 5], far: [138, 250, 3, 0], head: 1, body: { lean: 9, chest: 3, head: 3, tilt: 3 } },
	{ ms: 100, near: [102, 178, 3, 3], far: [120, 236], head: 1, body: { lean: 7, chest: 3, head: 3, tilt: 2.8 } },
	{ ms: 100, near: [80, 164, 1, 2], far: [100, 194], head: 1, body: { lean: 2, chest: 3, head: 3 } },
	{ ms: 88, near: [63, 132], far: [82, 146], body: { tilt: -6.5, chest: 3, head: 2 } },
	{ ms: 88, near: [52, 98], far: [64, 98], body: { tilt: -5.2, chest: 2, head: 2 } },
	{ ms: 88, near: [40, 64], far: [46, 50], body: { tilt: -3.8, chest: 2, head: 1 } },
	{ ms: 88, near: [27, 30], far: [26, 14], body: { tilt: -2.2, chest: 1, head: 1 } },
	{ ms: 88, near: [15, 5], far: [13, -8], body: { tilt: -0.8, chest: 1 } },
	{ ms: 88, behind: true, near: [9, 12, 0, 6, 0.5], far: [8, -20, -3, 0], body: { tilt: -0.4 } },
	{ ms: 128, behind: true, near: [3, 1, 0, 9, 1], far: [3, -34, -5, 0], body: { tilt: 0 } },
	{ ms: 20, behind: true, near: [3, 1, 0, 9, 1], far: [3, -34, -5, 0] },
] };

/**
 * Seven turns of 24 steps. moods: [from step, to step, how the upper body stands] of the whole round; foot: degrees of the raised
 * lower leg, kick: how it goes along a turn. The look at the viewer is at the end of the sixth turn.
 */
const WORKING = { rib: 7, breaths: 7, moods: [[8, 26, { tilt: 3, head: -2 }], [40, 62, { lean: 3, tilt: -2.5 }], [84, 112, { lean: -2, tilt: 3 }], [150, 166, { tilt: 2.5, head: -2 }]], tail: { deg: 25, lag: 2.6 }, foot: 4, kick: (u) => Math.sin(2 * Math.PI * u) ** 2, blinks: [10, 18] };

/** Four waves of 5 steps, then `rest` steps of 200 ms; from, to: degrees of the forearm, wrist: how far the hand lags; beats: swings of the tail. */
const ASKING = { waves: 4, per: 5, ms: 90, rest: 12, from: 3, to: -11, wrist: 0.4, chest: 5, head: 5, lean: 2, tilt: 1.5, hair: 3, beats: 2, tail: { deg: 24, lag: 2.6 }, blinks: [23, 25] };

/** File name -> its keys. */
export const MOTIONS = { idle: idle(IDLE), working: working(WORKING), asking: asking(ASKING) };
