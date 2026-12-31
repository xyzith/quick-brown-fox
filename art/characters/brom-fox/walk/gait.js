// The walk the owner picked in FOX-309 (round 1, number 1), with the head, the open hand and the moving body picked in
// FOX-335 (round 3, number 3). Units and phases as in ../run/gait.js: lengths are 1/4 px of a 256 px frame, angles
// degrees (positive = forward / toe up), the near foot lands at phase 0.
export const FRAMES = 12, CELL_MS = 83;
/** A foot lands on its heel with the toe up, is flat from `flat` to `from`, then rolls up on its toe (t: 0 = lands, 1 = leaves). */
const roll = (heel, flat, from, up) => (t) => (t < flat ? heel * (1 - t / flat) ** 1.5 : t < from ? 0 : -up * ((t - from) / (1 - from)) ** 1.6);
export const WALK = {
	// How far she moves per frame: the page has to move the picture by the same (step / 1024 of its width).
	step: 60,
	// Feet: down for more than half of the cycle, so that both are down when they change. rolls: the sole rolls from
	// heel to toe tip without sliding, instead of turning around the ball.
	down: 0.61, front: 262, roll: roll(16, 0.18, 0.5, 44), rolls: true,
	// The foot in the air: how high its lowest point gets and at what share of the way, and its angle on the way
	// ([share, degrees]), joined softly (join) to the time on the ground.
	air: { lift: 22, top: 0.45, foot: [[0.45, -20], [0.8, 12]] }, join: 0.6,
	// Body. A higher hip (or a longer step) and the leg no longer reaches: the planted foot leaves the ground.
	x: 40, hip: 522, bob: 6, low: 0.05, lean: 3, leanSwing: 0.6,
	// Arms: [middle, swing] of the upper arm and of the elbow's bend. farArm: where the far shoulder is; higher than in
	// the run, or bits of the far hand show below the skirt.
	arm: [-2, 17], elbow: [16, 7], farArm: [38, -16], armBack: 0.02,
	// What only follows, and the open hand (arm-open.png).
	head: 2, headSwing: 0.42, hair: [[0, 0], [7, 8]],
	hand: "armOpen", wrist: [4, 9], twist: 9, rise: 0.0035, hood: [[0, 0], [2, 5]], hem: [[-3, 0], [8, 3]],
	tail: 18, tailHang: 10, tailSwing: [4, 11], tailLate: 0.22,
	skirtOn: 105, skirtOff: 54, skirtRest: 15,
};
