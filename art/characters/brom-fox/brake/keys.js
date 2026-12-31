// The braking the owner picked in FOX-308 (round 1, number 4: both feet slide together, she sits back and both arms
// go forward), a key a cell; what each value means is at keyPose in ../run/rig.js. Lengths are 1/4 px of a 256 px
// frame, angles are degrees. x is the place on the page (0 = the left edge of the cell when she is at her place),
// so what keeps still in the page keeps its x. at: where the cell's left edge is. from: how far the first cell is
// from the run's last one, which is always cell 12. long: stretched (over 1) or squashed along the body, never the head.
/** The run's (gait.js). */
export const SKIRT = { skirtOn: 105, skirtOff: 54, skirtRest: 15 };
export const BRAKE = [
	{ from: 190, at: -340, ms: 60, hip: [196, 468], lean: 6, long: 1.02, feet: [[426, 14, 0], [60, -34, 130]], arms: [[-30, 50], [40, 104]], head: 2, hair: [-4, 0], skirt: 0 },
	{ at: -176, ms: 70, hip: [318, 440], lean: -9, long: 1.05, feet: [[568, 20, 0], [350, -6, 40]], arms: [[14, 78], [48, 104]], head: 0, hair: [22, 0], skirt: 4 },
	{ at: -66, ms: 80, hip: [390, 412], lean: -13, long: 1.04, feet: [[614, 18, 0], [500, 18, 0]], arms: [[48, 98], [66, 108]], head: -4, hair: [54, -8], skirt: 8 },
	{ at: -14, ms: 100, hip: [452, 440], lean: -7, long: 0.98, feet: [[630, 6, 0], [518, 6, 0]], arms: [[46, 84], [58, 92]], head: -8, hair: [82, -12], skirt: 11 },
	{ at: 0, ms: 120, hip: [534, 502], lean: 3, long: 0.96, feet: [[644, 0, 0], [528, 0, 0]], hand: "armOpen", arms: [[14, 40, 32], [24, 46, 40]], head: -7, hair: [76, -9], skirt: 8 },
];
/** She stands, its times together; only the tail still moves, in the last one it hangs still. */
export const STAND = { at: 0, hip: [538, 520], lean: 3, long: 1, feet: [[644, 0, 0], [528, 0, 0]], hand: "armOpen", arms: [[-4, 8, 11], [12, 24, 27]], head: -3, hair: [0, 0], skirt: 0 };
export const STAND_MS = [70, 80, 90, 100, 160];
/** The tail, see dragged in ../run/rig.js: [ms since the brake began, degrees up] of its root. */
export const TAIL = { rest: [-22, -32], late: 150, more: 1.3, keys: [[-60, -4], [0, 0], [60, 8], [130, 20], [210, 32], [310, 33], [430, 12], [500, -20], [580, -38], [670, -24], [760, -17], [850, -22], [930, -22]] };
