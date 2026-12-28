import assert from "node:assert/strict";
import { before, describe, test } from "node:test";
import { signEnvelope, Verifier, verifySignature } from "../src/envelope.ts";
import {
	exportPrivateJwk,
	generateSigningKey,
	importPrivateJwk,
	importPublicKey,
	keyId,
	type SigningKey,
} from "../src/keys.ts";

let device: SigningKey;
let other: SigningKey;

before(async () => {
	device = await generateSigningKey();
	other = await generateSigningKey();
});

function verifier(now = () => Date.now(), notBefore?: number) {
	return new Verifier({
		lookup: async (kid) =>
			kid === device.kid ? importPublicKey(device.pub) : undefined,
		now,
		notBefore,
	});
}

describe("keys", () => {
	test("public key is raw P-256 (65 bytes, base64url)", () => {
		assert.match(device.pub, /^[A-Za-z0-9_-]{87}$/);
	});

	test("kid is derived from the public key", async () => {
		assert.equal(device.kid, await keyId(device.pub));
		assert.notEqual(device.kid, other.kid);
	});

	test("rejects a malformed public key", async () => {
		await assert.rejects(importPublicKey("AAAA"));
	});

	test("default key is not extractable", async () => {
		assert.equal(device.privateKey.extractable, false);
		await assert.rejects(exportPrivateJwk(device.privateKey));
	});

	test("extractable key round trips through JWK", async () => {
		const k = await generateSigningKey({ extractable: true });
		const restored = await importPrivateJwk(
			await exportPrivateJwk(k.privateKey),
		);
		assert.equal(restored.kid, k.kid);
		assert.equal(restored.pub, k.pub);
		assert.equal(restored.privateKey.extractable, false);
		const env = await signEnvelope(restored, "t", { a: 1 });
		assert.ok(await verifySignature(env, await importPublicKey(k.pub)));
	});
});

describe("envelope", () => {
	test("signs {v,id,ts,from,type,body}", async () => {
		const env = await signEnvelope(device, "session.send", { text: "hi" });
		assert.equal(env.v, 1);
		assert.equal(env.from, device.kid);
		assert.equal(env.type, "session.send");
		assert.deepEqual(env.body, { text: "hi" });
		assert.equal(typeof env.id, "string");
		assert.ok(Math.abs(env.ts - Date.now()) < 1000);
		assert.ok(await verifySignature(env, await importPublicKey(device.pub)));
	});

	test("survives JSON transport", async () => {
		const env = await signEnvelope(device, "x", { b: [1, { z: 1, a: 2 }] });
		const wire = JSON.parse(JSON.stringify(env));
		assert.equal((await verifier().verify(wire)).ok, true);
	});

	for (const [field, value] of [
		["type", "session.create"],
		["body", { text: "rm -rf" }],
		["ts", 1],
		["id", "other"],
		["from", "someone"],
	] as const) {
		test(`tampered ${field} fails the signature`, async () => {
			const env = await signEnvelope(device, "session.send", { text: "hi" });
			const bad = { ...env, [field]: value };
			assert.equal(
				await verifySignature(bad, await importPublicKey(device.pub)),
				false,
			);
		});
	}

	test("signature by another key fails", async () => {
		const env = await signEnvelope(other, "x", {});
		assert.equal(
			await verifySignature(env, await importPublicKey(device.pub)),
			false,
		);
	});
});

describe("Verifier", () => {
	test("accepts a fresh envelope from a known key", async () => {
		const r = await verifier().verify(await signEnvelope(device, "x", {}));
		assert.deepEqual(r, { ok: true });
	});

	test("unknown key", async () => {
		const r = await verifier().verify(await signEnvelope(other, "x", {}));
		assert.deepEqual(r, { ok: false, reason: "unknown-key" });
	});

	test("a known kid with a forged signature", async () => {
		const env = await signEnvelope(other, "x", {});
		const r = await verifier().verify({ ...env, from: device.kid });
		assert.deepEqual(r, { ok: false, reason: "bad-signature" });
	});

	test("ts more than 60s old or ahead is stale", async () => {
		const v = verifier();
		const old = await signEnvelope(
			device,
			"x",
			{},
			{ ts: Date.now() - 61_000 },
		);
		const ahead = await signEnvelope(
			device,
			"x",
			{},
			{ ts: Date.now() + 61_000 },
		);
		assert.deepEqual(await v.verify(old), { ok: false, reason: "stale" });
		assert.deepEqual(await v.verify(ahead), { ok: false, reason: "stale" });
	});

	test("ts before notBefore is stale (replay across restart)", async () => {
		const start = Date.now();
		const env = await signEnvelope(device, "x", {}, { ts: start - 5_000 });
		assert.deepEqual(await verifier(Date.now, start).verify(env), {
			ok: false,
			reason: "stale",
		});
	});

	test("same id twice is a replay", async () => {
		const v = verifier();
		const env = await signEnvelope(device, "x", {});
		assert.deepEqual(await v.verify(env), { ok: true });
		assert.deepEqual(await v.verify(env), { ok: false, reason: "replay" });
	});

	test("a forged envelope does not burn its id", async () => {
		const v = verifier();
		const good = await signEnvelope(device, "x", {});
		await v.verify({ ...good, sig: (await signEnvelope(other, "x", {})).sig });
		assert.deepEqual(await v.verify(good), { ok: true });
	});

	test("forgets ids once they are outside the window", async () => {
		let now = Date.now();
		const v = verifier(() => now);
		for (let i = 0; i < 5; i++)
			await v.verify(await signEnvelope(device, "x", {}, { ts: now }));
		now += 200_000;
		await v.verify(await signEnvelope(device, "x", {}, { ts: now }));
		assert.equal(v.seenCount, 1);
	});

	for (const bad of [
		null,
		"str",
		{},
		{ v: 2, id: "a", ts: 1, from: "k", type: "x", body: {}, sig: "s" },
		{ v: 1, id: 1, ts: 1, from: "k", type: "x", body: {}, sig: "s" },
		{ v: 1, id: "a", ts: "1", from: "k", type: "x", body: {}, sig: "s" },
		{ v: 1, id: "a", ts: 1, from: "k", type: "x", sig: "s" },
	]) {
		test(`malformed ${JSON.stringify(bad)}`, async () => {
			assert.deepEqual(await verifier().verify(bad), {
				ok: false,
				reason: "malformed",
			});
		});
	}
});
