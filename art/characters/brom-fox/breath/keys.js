// The done pose's breath, one line per point in time: the chest widens without lifting her and the head tips back, the eyes
// closed; out in one short push with a nod, the eyes open and the eyebrow drawn down.
//
// ms: how long until the next line; the page moves smoothly between them (../motion/export.mjs). In px of done-bare.webp,
// up from its place: chest (and shoulders), arms, head; wide: how far each side of the chest goes outward. In degrees,
// clockwise: tilt (the head around the nape). face: the pictures of ../poses/src/ laid over the head from this line on.

/** The closed eye while she breathes in, and the look she keeps after it. */
const SHUT = ["done-eye"];
export const PROUD = ["done-brow", "done-smile"];

export const BREATH = [
	{ ms: 150, chest: 0, arms: 0, head: 0, wide: 0, tilt: -2, face: [] },
	{ ms: 150, chest: 0, arms: 0, head: 0, wide: 0, tilt: -2, face: SHUT },
	{ ms: 170, chest: 0.5, arms: 0.3, head: 0, wide: 1.1, tilt: -2.48, face: SHUT },
	{ ms: 180, chest: 0.9, arms: 0.7, head: 0, wide: 1.9, tilt: -4.08, face: SHUT },
	{ ms: 280, chest: 1, arms: 0.8, head: 0, wide: 2.2, tilt: -5.2, face: SHUT },
	{ ms: 50, chest: 1, arms: 0.8, head: 0, wide: 2.2, tilt: -5.408, face: SHUT },
	{ ms: 60, chest: 0, arms: 0, head: -0.5, wide: 0.7, tilt: -2, face: PROUD },
	{ ms: 130, chest: -1, arms: -0.8, head: -2, wide: -0.6, tilt: 1.2, face: PROUD },
	{ ms: 170, chest: -0.8, arms: -0.6, head: -2, wide: -0.5, tilt: 1.2, face: PROUD },
	{ ms: 200, chest: -0.3, arms: -0.2, head: -0.7, wide: -0.2, tilt: -0.88, face: PROUD },
];
