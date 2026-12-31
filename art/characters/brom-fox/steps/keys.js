// Units and angles as at keyPose in ../run/rig.js. x is the place on the page, where the walk's cell 1 has its left
// edge at 0 and each further one 60 on; at: where the cell's left edge is. walk: [cell of the walk, counted from 0; how
// much of its arms, head, hair, tail and lean the cell has already, the rest is the stand's]; lean, head, hair
// and arms are on top of that. tip: the share for the tail's tip, which follows later than its root. feet: near, far.
/** How she stands: the brake's last cell, moved so that her hip is in the middle of the frame and a turn keeps it there. */
export const STAND = { hip: [512, 520], lean: 3, long: 1, feet: [[618, 0, 0], [502, 0, 0]], arms: [[-4, 8, 11], [12, 24, 27]], hand: "armOpen", head: -3, hair: [0, 0], tail: [-22, -27, -32], skirt: 0, skirtOn: 105, skirtOff: 54, skirtRest: 15 };
/** From the stand, with its cell at `at`, to cell `to` of the walk (counted from 0). */
export const START = {
	at: 81, to: 3, cells: [
		{ at: 86, ms: 90, hip: [608, 518], feet: [{ ball: 774, up: 0 }, { ball: 658, up: -10 }], walk: [1, 0.25], tip: 0.1, lean: 1 },
		{ at: 106, ms: 85, hip: [640, 520], feet: [{ ball: 774, up: 0 }, { ball: 658, up: -26 }], walk: [2, 0.55], tip: 0.3, lean: 1 },
		{ at: 138, ms: 83, hip: [684, 524], feet: [{ ball: 774, up: 0 }, { ball: 658, up: -42 }], walk: [2.5, 0.85], tip: 0.65 },
	],
};
/** After cell `from` of the walk (counted from 0). The last cell is the stand. */
export const STOP = {
	from: 11, cells: [
		{ at: 723, ms: 83, hip: [1269, 517], feet: [{ ball: 1494, up: 12 }, { ball: 1134, up: -26 }], walk: [12.6, 0.85], tip: 1 },
		{ at: 759, ms: 90, hip: [1293, 513], feet: [{ ball: 1494, up: 0 }, [1134, -36, 16]], walk: [13, 0.55], tip: 0.9 },
		{ at: 784, ms: 100, hip: [1306, 516], feet: [{ ball: 1494, up: 0 }, [1235, -20, 18]], walk: [13.6, 0.25], tip: 0.6 },
		{ at: 801, ms: 100, hip: [1313, 520], feet: [{ ball: 1494, up: 0 }, { ball: 1378, up: 0 }], walk: [12, 0] },
	],
};
