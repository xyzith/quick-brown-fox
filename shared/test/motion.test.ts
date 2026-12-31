import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	ANIMATION_MAX_BYTES,
	blockerImagesProblem,
	MOTION_TYPE,
	type MotionImage,
	packImage,
	unpackImage,
} from "../src/images.ts";
import { type Motion, parseMotion, restKey } from "../src/motion.ts";

const motion = (over: object = {}) => ({
	width: 40,
	height: 30,
	pictures: {
		"box.png": {},
		"flap.png": { points: [0, 0, 8, 0, 0, 8], triangles: [0, 1, 2] },
	},
	frames: {
		a: [{ picture: "box.png" }, { picture: "flap.png", alpha: 0.5 }],
		b: [{ picture: "flap.png", to: [1, 1, 9, 1, 1, 9] }],
	},
	keys: [
		{ frame: "a", ms: 100, tween: 50, fps: 8 },
		{ frame: "b", ms: 200 },
	],
	...over,
});
const parse = (over: object) => parseMotion(JSON.stringify(motion(over)));

describe("a motion's data", () => {
	test("reads as it is, and says which key it rests on", () => {
		const read = parse({});
		assert.deepEqual(read.keys, motion().keys);
		assert.equal(restKey(read), 1, "played once: the last");
		assert.equal(restKey(parse({ loop: [0, 1] })), 0, "the loop's first");
	});

	const frames = (layer: object) => ({ frames: { a: [layer], b: [] } });
	const flap = (mesh: object) => ({
		pictures: { "box.png": {}, "flap.png": mesh },
	});
	const wrong: [string, object, RegExp][] = [
		["no size", { width: 0 }, /width/],
		["a huge size", { height: 1e9 }, /height/],
		["no keys", { keys: [] }, /keys/],
		["an unknown frame", { keys: [{ frame: "c", ms: 9 }] }, /frame/],
		["no time", { keys: [{ frame: "a", ms: 0 }] }, /ms/],
		["an endless time", { keys: [{ frame: "a", ms: 1e12 }] }, /ms/],
		[
			"a tween longer than its key",
			{ keys: [{ frame: "a", ms: 5, tween: 6 }] },
			/tween/,
		],
		["draws per second", { keys: [{ frame: "a", ms: 5, fps: 1000 }] }, /fps/],
		["a loop out of the keys", { loop: [0, 3] }, /loop/],
		["an unlisted picture", frames({ picture: "x.png" }), /x\.png/],
		["alpha", frames({ picture: "box.png", alpha: 2 }), /alpha/],
		["too few points", frames({ picture: "flap.png", to: [1, 2] }), /to/],
		[
			"a point that is no number",
			frames({ picture: "flap.png", to: [1, 1, 9, 1, 1, null] }),
			/to/,
		],
		[
			"a point far away",
			frames({ picture: "flap.png", to: [1, 1, 9, 1, 1, 1e7] }),
			/to/,
		],
		[
			"a triangle of a point it does not have",
			flap({ points: [0, 0, 8, 0, 0, 8], triangles: [0, 1, 3] }),
			/triangles/,
		],
		["points alone", flap({ points: [0, 0, 8, 0, 0, 8] }), /triangles/],
		["a path for a name", { pictures: { "../box.png": {} } }, /box\.png/],
	];
	for (const [name, over, reason] of wrong)
		test(`refused: ${name}`, () => {
			assert.throws(
				() => parse(over),
				(e: Error) => /^Bad motion: /.test(e.message) && reason.test(e.message),
			);
		});

	test("refused: no JSON, and JSON that is no motion", () => {
		for (const text of ["", "{", "null", "[]", '"a"'])
			assert.throws(() => parseMotion(text), /^Error: Bad motion: /, text);
	});
});

describe("a motion among a blocker's images", () => {
	const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
	const png = (pad = 0) => ({
		mediaType: "image/png",
		data: Buffer.concat([Buffer.from(PNG), Buffer.alloc(pad)]).toString(
			"base64",
		),
	});
	const image = (
		pictures: MotionImage["pictures"],
		data: Partial<Motion> = {},
	): MotionImage => ({
		motion: {
			mediaType: MOTION_TYPE,
			data: Buffer.from(JSON.stringify(motion(data))).toString("base64"),
		},
		pictures,
	});
	const both = { "box.png": png(), "flap.png": png(1) };

	test("is taken whole, and is the same after it was kept in parts", () => {
		const img = image(both);
		assert.equal(blockerImagesProblem([img]), undefined);
		assert.deepEqual(unpackImage(packImage(img)), img);
	});

	test("is refused with the reason", () => {
		const refused = (img: MotionImage, reason: RegExp) =>
			assert.match(blockerImagesProblem([img]) ?? "", reason);
		refused(image({ "box.png": png() }), /flap\.png is missing/);
		refused(image({ ...both, "x.png": png() }), /x\.png/);
		refused(image({ ...both, "box.png": { ...png(), data: "AAAA" } }), /box/);
		refused(image(both, { keys: [] }), /Bad motion: .*keys/);
		refused(
			image({ ...both, "box.png": png(ANIMATION_MAX_BYTES) }),
			/Motion too large/,
		);
	});
});
