// The braking the owner picked in FOX-308 (round 1, number 4: both feet slide together, she sits back and both arms
// go forward), a key a cell; what each value means is at keyPose in ../run/rig.js. Lengths are 1/4 px of a 256 px
// frame, angles are degrees. x is the place on the page (0 = the left edge of the cell when she is at her place),
// so what keeps still in the page keeps its x. at: where the cell's left edge is. from: how far the first cell is
// from the run's last one, which is always cell 12. long: stretched (over 1) or squashed along the body, never the head.
/** The run's (gait.js). */
export const SKIRT = { skirtOn: 105, skirtOff: 54, skirtRest: 15 };
export const BRAKE = [
	{ from: 190, at: -340, ms: 60, hip: [196, 468], lean: 6, long: 1.02, feet: [[426, 14, 0], [60, -34, 130]], arms: [[-30, 50], [40, 104]], head: 4, hair: [-4, 0], tail: 6, tailTip: 10, skirt: 0 },
	{ at: -176, ms: 70, hip: [318, 440], lean: -9, long: 1.05, feet: [[568, 20, 0], [350, -6, 40]], arms: [[14, 78], [48, 104]], head: 0, hair: [22, 0], tail: 20, tailTip: 40, skirt: 4 },
	{ at: -66, ms: 80, hip: [390, 412], lean: -13, long: 1.04, feet: [[614, 18, 0], [500, 18, 0]], arms: [[48, 98], [66, 108]], head: -4, hair: [54, -8], tail: 36, tailTip: 70, skirt: 8 },
	{ at: -14, ms: 100, hip: [452, 440], lean: -7, long: 0.98, feet: [[630, 6, 0], [518, 6, 0]], arms: [[46, 84], [58, 92]], head: -8, hair: [82, -12], tail: 48, tailTip: 88, skirt: 11 },
	{ at: 0, ms: 120, hip: [534, 502], lean: 3, long: 0.96, feet: [[644, 0, 0], [528, 0, 0]], arms: [[14, 40], [24, 46]], head: -7, hair: [76, -9], tail: 40, tailTip: 84, skirt: 8 },
	{ at: 0, ms: 500, hip: [538, 520], lean: 3, long: 1, feet: [[644, 0, 0], [528, 0, 0]], arms: [[-4, 8], [12, 24]], head: -3, hair: [0, 0], tail: -22, tailTip: -24, skirt: 0 },
];
