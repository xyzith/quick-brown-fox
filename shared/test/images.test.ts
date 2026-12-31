import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	ANIMATION_MAX_BYTES,
	BLOCKER_IMAGE_MAX_COUNT,
	blockerImagesProblem,
	cellTimesProblem,
	decodedSize,
	IMAGE_MAX_BYTES,
	imageProblem,
	imageTypeProblem,
	isBase64,
	packImage,
	sniffImage,
	unpackImage,
} from "../src/images.ts";
import { CELL_MAX_MS } from "../src/motion.ts";
import {
	parseCommandBody,
	SLASH_WITH_IMAGES,
	sendProblem,
} from "../src/protocol.ts";

const SID = "0b5c2f6e-3a43-4c39-9a51-6f1e8f1d2c3b";
const b64 = (bytes: number[], pad = 0) =>
	Buffer.concat([Buffer.from(bytes), Buffer.alloc(pad)]).toString("base64");
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff, 0xe0];
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

describe("images (FOX-15)", () => {
	test("sniffImage knows the four listed types by their first bytes", () => {
		const head = (b: number[]) => new Uint8Array([...b, ...Array(12).fill(0)]);
		assert.equal(sniffImage(head(PNG)), "image/png");
		assert.equal(sniffImage(head(JPEG)), "image/jpeg");
		assert.equal(sniffImage(head(ascii("GIF89a"))), "image/gif");
		assert.equal(sniffImage(head(ascii("GIF87a"))), "image/gif");
		assert.equal(
			sniffImage(head([...ascii("RIFF"), 1, 2, 3, 4, ...ascii("WEBP")])),
			"image/webp",
		);
		assert.equal(sniffImage(head(ascii("RIFF....WAVE"))), undefined);
		assert.equal(sniffImage(head(ascii("<svg "))), undefined);
	});

	test("base64: padded standard only; decoded size counts the padding", () => {
		assert.ok(isBase64("iVBORw=="));
		assert.equal(isBase64("iVBORw"), false, "unpadded");
		assert.equal(isBase64("iV_ORw=="), false, "base64url");
		assert.equal(decodedSize(Buffer.alloc(5).toString("base64")), 5);
		assert.equal(decodedSize(Buffer.alloc(6).toString("base64")), 6);
	});

	test("imageProblem: type, header, size and count, each with its reason", () => {
		const png = { mediaType: "image/png", data: b64(PNG, 100) };
		assert.equal(imageProblem([png]), undefined);
		assert.equal(imageProblem([]), undefined);
		assert.match(
			imageProblem([{ ...png, mediaType: "image/svg+xml" }]) ?? "",
			/Unsupported image type: image\/svg\+xml/,
		);
		assert.match(
			imageProblem([{ mediaType: "image/png", data: b64(JPEG, 10) }]) ?? "",
			/File header does not match the type: says image\/png, but the header is image\/jpeg/,
		);
		assert.match(
			imageProblem([{ mediaType: "image/png", data: b64([1, 2, 3], 10) }]) ??
				"",
			/the header is no known image format/,
		);
		assert.match(
			imageProblem([{ mediaType: "image/png", data: "%%%%" }]) ?? "",
			/is not base64/,
		);
		assert.match(imageProblem(Array(5).fill(png)) ?? "", /At most 4 images/);
		// The cap is for all of one message's images together.
		const half = {
			mediaType: "image/png",
			data: b64(PNG, IMAGE_MAX_BYTES / 2),
		};
		assert.equal(imageProblem([half]), undefined);
		assert.match(
			imageProblem([half, half]) ?? "",
			/Images too large: .*may total 512 KB/,
		);
	});

	test("imageTypeProblem: type and header of one image, never its size (FOX-159)", () => {
		const big = { mediaType: "image/png", data: b64(PNG, IMAGE_MAX_BYTES) };
		assert.equal(imageTypeProblem(big), undefined);
		assert.match(imageProblem([big]) ?? "", /Images too large/);
		assert.match(
			imageTypeProblem({ mediaType: "image/svg+xml", data: b64(PNG) }) ?? "",
			/Unsupported image type/,
		);
		assert.match(
			imageTypeProblem({ mediaType: "image/png", data: b64(JPEG, 8) }) ?? "",
			/File header does not match the type/,
		);
	});

	test("sendProblem: a / message cannot carry images, whatever the images; without images it can go (FOX-15, FOX-95)", () => {
		const png = { mediaType: "image/png", data: b64(PNG, 100) };
		assert.equal(sendProblem("/help", [png]), SLASH_WITH_IMAGES);
		assert.equal(sendProblem("/help"), undefined);
		assert.equal(sendProblem("look", [png]), undefined);
		assert.match(
			sendProblem("look", [{ ...png, mediaType: "image/svg+xml" }]) ?? "",
			/Unsupported image type/,
		);
	});

	test("session.send takes images, then text may be empty; never neither", () => {
		const images = [{ mediaType: "image/png", data: b64(PNG) }];
		assert.deepEqual(
			parseCommandBody("session.send", { sessionId: SID, text: "", images }),
			{
				ok: true,
				body: { sessionId: SID, text: "", images },
			},
		);
		assert.deepEqual(
			parseCommandBody("session.send", { sessionId: SID, text: "t" }),
			{
				ok: true,
				body: { sessionId: SID, text: "t" },
			},
		);
		for (const bad of [
			{ sessionId: SID, text: "" },
			{ sessionId: SID, text: "", images: [] },
			{ sessionId: SID, text: "t", images: "x" },
			{ sessionId: SID, text: "t", images: [{ mediaType: "image/png" }] },
			{ sessionId: SID, text: "t", images: Array(5).fill(images[0]) },
		])
			assert.equal(
				parseCommandBody("session.send", bad).ok,
				false,
				JSON.stringify(bad),
			);
	});
});

describe("a blocker's animations (FOX-293)", () => {
	const png = (pad = 0) => ({
		mediaType: "image/png" as const,
		data: b64(PNG, pad),
	});
	const animation = (cells: number, pad = 0) => ({
		cells: Array.from({ length: cells }, () => ({ ...png(pad), ms: 100 })),
	});

	test("two cells at least, each with a whole number of ms", () => {
		assert.equal(cellTimesProblem([1, CELL_MAX_MS]), undefined);
		assert.match(cellTimesProblem([100]) ?? "", /at least 2 cells/);
		for (const ms of [0, -1, 1.5, CELL_MAX_MS + 1, Number.NaN, "80", undefined])
			assert.match(cellTimesProblem([100, ms]) ?? "", /whole number of ms/);
	});

	test("an animation counts as one picture, its cells together; each picture has the size cap to itself (FOX-312)", () => {
		assert.equal(
			blockerImagesProblem([animation(BLOCKER_IMAGE_MAX_COUNT + 1), png()]),
			undefined,
		);
		assert.ok(
			blockerImagesProblem(
				Array.from({ length: BLOCKER_IMAGE_MAX_COUNT + 1 }, () => animation(2)),
			),
		);
		const most = IMAGE_MAX_BYTES - PNG.length;
		assert.equal(
			blockerImagesProblem([animation(2, most), png(most), png(most)]),
			undefined,
		);
		assert.match(
			blockerImagesProblem([png(), png(most + 1)]) ?? "",
			/Image too large: .*each image may be 512 KB/,
		);
	});

	test("an animation's different pictures have 3 MB together, a repeated one counted once (FOX-340)", () => {
		const third = ANIMATION_MAX_BYTES / 3 - PNG.length;
		const cells = [0, 1, 2].map((k) => ({ ...png(third - k), ms: 100 }));
		assert.equal(
			blockerImagesProblem([{ cells: [...cells, ...cells, ...cells] }]),
			undefined,
		);
		assert.match(
			blockerImagesProblem([
				{ cells: [...cells, { ...png(third - 3), ms: 100 }] },
			]) ?? "",
			/Animation too large: .*may total 3072 KB/,
		);
	});

	test("packed, a repeated picture is there once; unpacked, all is as it was (FOX-340)", () => {
		const [a, b] = [png(1), png(2)];
		const image = {
			cells: [
				{ ...a, ms: 80 },
				{ ...b, ms: 90 },
				{ ...a, ms: 200 },
			],
		};
		const packed = packImage(image);
		assert.deepEqual(packed.pictures, [a, b]);
		assert.deepEqual(unpackImage(packed), image);
		assert.deepEqual(unpackImage(packImage(a)), a);
	});

	test("a cell that is no image is refused", () => {
		const bad = animation(2);
		bad.cells[1].data = b64(JPEG);
		assert.ok(blockerImagesProblem([bad]));
		// The same data under a type of its own is not a repeat (FOX-340).
		for (const at of [0, 1]) {
			const page = animation(2);
			Object.assign(page.cells[at], { mediaType: "text/html" });
			assert.match(blockerImagesProblem([page]) ?? "", /Unsupported/);
		}
	});
});
