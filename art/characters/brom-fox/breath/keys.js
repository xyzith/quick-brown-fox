// The done pose's breath, one line per point in time: the chest first and wide, the head late and tipped back a little.
//
// ms: how long until the next line; the page moves smoothly between them (../motion/export.mjs). tween: the last ms of
// it in which it does, where that is not what export.mjs works out from ms. In px of done.webp, up from its place: chest (and shoulders), arms, head; wide: how
// far each side of the chest goes outward. In degrees, clockwise: tail (at the tip, which goes left and up), tilt
// (the head around the nape). A head moved by whole px without a tilt
// keeps its very pixels; a tilt resamples it, which only shows enlarged.
export const BREATH = [
	{ ms: 180, chest: 0, arms: 0, head: 0, tail: 0, wide: 0, tilt: 0 },
	{ ms: 220, chest: 2.5, arms: 1.8, head: 0, tail: 0, wide: 0.7, tilt: 0 },
	{ ms: 220, chest: 5, arms: 3.8, head: 1, tail: 0, wide: 1.4, tilt: 0 },
	{ ms: 220, chest: 6.5, arms: 5, head: 3, tail: 0.4, wide: 2, tilt: -0.3 },
	{ ms: 240, chest: 7, arms: 5.5, head: 5, tail: 1.2, wide: 2.3, tilt: -0.9 },
	{ ms: 260, chest: 7, arms: 5.5, head: 7, tail: 2, wide: 2.4, tilt: -1.5 },
	// The held breath goes out at once.
	{ ms: 540, tween: 80, chest: 7, arms: 5.5, head: 7, tail: 2.6, wide: 2.4, tilt: -1.8 },
	{ ms: 80, chest: 4, arms: 3, head: 7, tail: 2.8, wide: 1.3, tilt: -1.5 },
	{ ms: 80, chest: 0.5, arms: 0.4, head: 3, tail: 2.6, wide: 0.2, tilt: -0.7 },
	{ ms: 180, chest: -1.5, arms: -1.2, head: 0, tail: 1.6, wide: -0.3, tilt: 0 },
	{ ms: 300, chest: -0.8, arms: -0.6, head: -1, tail: 0.5, wide: -0.1, tilt: 0.3 },
	{ ms: 300, chest: 0, arms: 0, head: 0, tail: -0.3, wide: 0, tilt: 0 },
];
