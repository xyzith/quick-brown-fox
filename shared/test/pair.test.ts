import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { generateSigningKey } from "../src/keys.ts";
import { normalizePairCode, pairCode, pairCodeMatches } from "../src/pair.ts";

describe("pairCode", () => {
	test("8 base32 chars, deterministic", async () => {
		const d = await generateSigningKey();
		const r = await generateSigningKey();
		const code = await pairCode(d.pub, r.pub);
		assert.match(code, /^[A-Z2-7]{8}$/);
		assert.equal(await pairCode(d.pub, r.pub), code);
	});

	test("changes if either key is swapped (MITM by the hub)", async () => {
		const d = await generateSigningKey();
		const r = await generateSigningKey();
		const evil = await generateSigningKey();
		const code = await pairCode(d.pub, r.pub);
		assert.notEqual(await pairCode(evil.pub, r.pub), code);
		assert.notEqual(await pairCode(d.pub, evil.pub), code);
		assert.notEqual(await pairCode(r.pub, d.pub), code);
	});

	test("typed input is normalized", async () => {
		assert.equal(normalizePairCode(" abcd-efgh \n"), "ABCDEFGH");
		const d = await generateSigningKey();
		const r = await generateSigningKey();
		const code = await pairCode(d.pub, r.pub);
		const typed = `${code.slice(0, 4).toLowerCase()} ${code.slice(4)}`;
		assert.equal(pairCodeMatches(typed, code), true);
		assert.equal(
			pairCodeMatches("AAAAAAAA", code === "AAAAAAAA" ? "BBBBBBBB" : code),
			false,
		);
		assert.equal(pairCodeMatches("", code), false);
	});
});
