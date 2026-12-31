// The run the owner picked in FOX-294 (round 1, number 3: sprint), with the motion blur picked in FOX-311 (round 2,
// number 3) and the moving body and level head picked in FOX-335 (round 3, number 7). A gait is only numbers: another
// movement with the same pieces starts from a copy of this file. Lengths are 1/4 px of a 256 px frame. Angles are degrees:
// 0 = straight down, positive = forward / toe up. p is the phase of the cycle, 0 to 1; the near foot lands at 0.
export const FRAMES = 12, CYCLE_MS = 600;
/** Each foot rolls up on its toe over the last part of its time on the ground (t: 0 = lands, 1 = leaves). */
const roll = (from, up) => (t) => (t < from ? 0 : -up * ((t - from) / (1 - from)) ** 1.6);
export const RUN = {
	// How far she moves per frame. mascot-moves.ts moves the picture by the same (STRIDE there = step / 4).
	step: 112,
	// Feet: the share of the cycle a foot is down, where it lands before the middle of the frame, its roll.
	down: 0.28, front: 270, roll: roll(0.4, 56), rolls: true,
	// The leg in the air: [phase, thigh, knee bend, foot against shin], joined softly (join) to the time on the ground.
	swing: [[0.4, -30, 74, -28], [0.54, 16, 124, -20], [0.68, 66, 118, -8], [0.83, 66, 62, 2]], join: 0.7,
	// Body: hip place and height, how far it bobs, the phase it is lowest, lean.
	x: 70, hip: 484, bob: 15, low: 0.12, lean: 18, leanSwing: 1.5,
	// Arms: [middle, swing] of the upper arm and of the elbow's bend, and the phase the near arm is furthest back.
	arm: [-6, 52], elbow: [88, 14], armBack: 0,
	// What only follows: small swings, a little late.
	head: 5, headSwing: 0.7, hair: [[-16, 0], [12, 18]],
	twist: 14, rise: 0.0063, wrist: [0, 4], hood: [[-4, 0], [4, 10]], hem: [[-14, -6], [16, 12]],
	tail: 2, tailHang: 0, tailSwing: [9, 24], tailLate: 0.24,
	// Skirt: its front and back edge lie on the thigh this far (skirtOn) below the hip and this far off its middle.
	skirtOn: 105, skirtOff: 54, skirtRest: 15,
	// Motion blur of arms, tail and the legs in the air: how much of the way since the cell before is smeared.
	blur: 0.6,
};
