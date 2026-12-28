import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { fromBase64Url, toBase64Url } from "../src/b64.ts";
import { canonicalJson } from "../src/canonical.ts";

describe("canonicalJson", () => {
	test("sorts keys at every depth", () => {
		assert.equal(
			canonicalJson({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: null } }),
			'{"a":{"c":null,"d":[3,{"x":2,"y":1}]},"b":1}',
		);
	});

	test("same value regardless of insertion order", () => {
		assert.equal(
			canonicalJson({ x: 1, y: "z" }),
			canonicalJson({ y: "z", x: 1 }),
		);
	});

	test("drops undefined object values like JSON.stringify", () => {
		assert.equal(canonicalJson({ a: undefined, b: 2 }), '{"b":2}');
	});

	test("escapes strings like JSON", () => {
		assert.equal(canonicalJson('a"\n中'), JSON.stringify('a"\n中'));
	});

	test("rejects non-finite numbers and non-JSON values", () => {
		assert.throws(() => canonicalJson(Number.NaN));
		assert.throws(() => canonicalJson({ a: Number.POSITIVE_INFINITY }));
		assert.throws(() => canonicalJson([undefined]));
		assert.throws(() => canonicalJson({ f: () => 1 }));
		assert.throws(() => canonicalJson(1n));
	});

	test("survives a JSON round trip unchanged", () => {
		const v = { z: [1, "2", true, null], a: { é: 0.5 } };
		assert.equal(
			canonicalJson(JSON.parse(JSON.stringify(v))),
			canonicalJson(v),
		);
	});
});

describe("base64url", () => {
	test("round trips arbitrary bytes", () => {
		const bytes = new Uint8Array(256).map((_, i) => i);
		assert.deepEqual(fromBase64Url(toBase64Url(bytes)), bytes);
	});

	test("has no padding or +/", () => {
		const s = toBase64Url(new Uint8Array([0xfb, 0xff, 0xfe, 0x01]));
		assert.match(s, /^[A-Za-z0-9_-]+$/);
	});

	test("rejects invalid input", () => {
		assert.throws(() => fromBase64Url("ab+c"));
		assert.throws(() => fromBase64Url("a"));
	});
});
