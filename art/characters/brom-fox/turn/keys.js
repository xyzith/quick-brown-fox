// A cell: ms; side: which way she looks (for turn-right it is the other one); view: what of her body is seen, the stand,
// "quarter" (half from the front) or "front"; looks: the same for her head, when it is not the body's. sink: how far she
// goes down. head: chin up; hair: how far its tips are thrown forward and down (front: to the side she came from); tail:
// its angles up, at root, middle and tip; tailWide: its length across the picture, against its real one, at root and
// tip. What is not given is the stand's (../steps/keys.js). blur: how much of the way from `from`, where hair and tail
// come from in this cell's terms, to their place is smeared; none = sharp. Lengths are 1/4 px of a 256 px frame, angles
// degrees.
/** Her drawn figure: from its soles to the top of its collar, as high as when she stands; from its soles to the head's joint, above the neck; how wide, against the drawing. */
export const FIGURE = { high: { front: 764, quarter: 768 }, head: 766, wide: { front: 0.93, quarter: 1 } };
/** From standing to one side to standing to the other, which is the last cell. */
export const TURN = [
	{ ms: 60, side: "right", view: "quarter", hair: [-60, -14], tail: [-12, -20, -29], tailWide: [0.8, 0.95], blur: 0.9, from: { hair: [0, 0], tail: [-20, -26, -32], tailWide: [1, 1.05] } },
	{ ms: 70, side: "right", view: "front", hair: [74, -12], tail: [8, -1, -18], tailWide: [0.45, 0.75], blur: 0.9, from: { hair: [10, -10], tail: [-4, -13, -26], tailWide: [0.8, 0.95] } },
	{ ms: 70, side: "left", view: "quarter", hair: [90, -26], tail: [4, 22, 43], tailWide: [0.85, 0.5], blur: 0.9, from: { hair: [0, 0], tail: [12, 30, 58], tailWide: [0.5, 0.4] } },
	{ ms: 80, side: "left", view: "stand", hair: [56, -10], tail: [-16, 1, 29], tailWide: [1, 0.95], blur: 0.6, from: { hair: [100, -20], tail: [-3, 19, 46], tailWide: [0.9, 0.7] } },
	{ ms: 80, side: "left", view: "stand" },
];
