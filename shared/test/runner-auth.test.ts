import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	generateSigningKey,
	newNonce,
	pairCode,
	parseHubToBrowserFrame,
	parseHubToRunnerFrame,
	parseRunnerFrame,
	runnerKeyCode,
	signEnvelope,
	signRunnerAuth,
	verifyRunnerAuth,
} from "../src/index.ts";

describe("runner challenge", () => {
	test("a signature verifies only for its nonce and key", async () => {
		const k = await generateSigningKey();
		const other = await generateSigningKey();
		const n = newNonce();
		assert.notEqual(n, newNonce());
		const sig = await signRunnerAuth(k, n);
		assert.equal(await verifyRunnerAuth(k.pub, n, sig), true);
		assert.equal(await verifyRunnerAuth(k.pub, newNonce(), sig), false);
		assert.equal(await verifyRunnerAuth(other.pub, n, sig), false);
		assert.equal(
			await verifyRunnerAuth(k.pub, n, await signRunnerAuth(other, n)),
			false,
		);
		assert.equal(await verifyRunnerAuth(k.pub, n, "AAAA"), false);
		assert.equal(await verifyRunnerAuth("not-a-key", n, sig), false);
	});

	test("an envelope signature is never a challenge answer", async () => {
		const k = await generateSigningKey();
		const n = newNonce();
		const env = await signEnvelope(k, "runner.auth", { nonce: n });
		assert.equal(await verifyRunnerAuth(k.pub, n, env.sig), false);
	});

	test("key code: 12 base32 chars in groups of four, stable, differs per key", async () => {
		const a = await generateSigningKey();
		const b = await generateSigningKey();
		const code = await runnerKeyCode(a.pub);
		assert.match(code, /^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);
		assert.equal(await runnerKeyCode(a.pub), code);
		assert.notEqual(await runnerKeyCode(b.pub), code);
		// Device pair codes keep their old 8-char form.
		assert.match(await pairCode(a.pub, b.pub), /^[A-Z2-7]{8}$/);
	});
});

describe("handshake frames", () => {
	test("hub: stop thresholds, whole percents only (FOX-197)", () => {
		const f = {
			t: "thresholds",
			accounts: [{ account: "acct-a", five_hour: 95, seven_day: 97 }],
		};
		assert.deepEqual(parseHubToRunnerFrame(JSON.stringify(f)), f);
		const bad = { ...f, accounts: [{ ...f.accounts[0], five_hour: 0 }] };
		assert.equal(parseHubToRunnerFrame(JSON.stringify(bad)), undefined);
	});

	test("runner: hello with a name hint, auth", () => {
		assert.deepEqual(
			parseRunnerFrame(
				JSON.stringify({
					t: "hello",
					runnerPub: "P",
					protocol: 1,
					name: " NOVA ",
				}),
			),
			{ t: "hello", runnerPub: "P", protocol: 1, name: "NOVA" },
		);
		assert.deepEqual(
			parseRunnerFrame(JSON.stringify({ t: "auth", sig: "S" })),
			{ t: "auth", sig: "S" },
		);
		assert.equal(parseRunnerFrame(JSON.stringify({ t: "auth" })), undefined);
	});

	test("hub → runner: challenge and auth.state; nothing else new", () => {
		assert.deepEqual(
			parseHubToRunnerFrame(JSON.stringify({ t: "challenge", nonce: "N" })),
			{ t: "challenge", nonce: "N" },
		);
		assert.deepEqual(
			parseHubToRunnerFrame(
				JSON.stringify({
					t: "auth.state",
					state: "paired",
					id: "rho",
					name: "Rho",
				}),
			),
			{ t: "auth.state", state: "paired", id: "rho", name: "Rho" },
		);
		assert.deepEqual(
			parseHubToRunnerFrame(
				JSON.stringify({ t: "auth.state", state: "pending", role: "boss" }),
			),
			{ t: "auth.state", state: "pending" },
		);
		assert.equal(
			parseHubToRunnerFrame(JSON.stringify({ t: "auth.state", state: "root" })),
			undefined,
		);
	});

	test("hub → browser: runners hint", () => {
		assert.deepEqual(parseHubToBrowserFrame(JSON.stringify({ t: "runners" })), {
			t: "runners",
		});
	});
});
