import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	badRepoSettings,
	checkRepoConfig,
	generateSigningKey,
	importPublicKey,
	isRepoConfig,
	signRepoConfig,
} from "../src/index.ts";

const S = {
	name: "other-repo",
	url: "git@example.invalid:o/other-repo.git",
	path: "work/other-repo",
	deploy: "echo deployed\n",
};

describe("repo settings (FOX-128)", () => {
	test("badRepoSettings: good settings pass; each bad field is named", () => {
		assert.equal(badRepoSettings(S), undefined);
		assert.match(badRepoSettings({ ...S, name: "a b" }) ?? "", /name/i);
		assert.match(badRepoSettings({ ...S, url: "-uhoh" }) ?? "", /Git URL/);
		assert.match(badRepoSettings({ ...S, url: "" }) ?? "", /Git URL/);
		assert.match(badRepoSettings({ ...S, path: "../x" }) ?? "", /path/i);
		assert.match(badRepoSettings({ ...S, path: "/srv/x" }) ?? "", /path/i);
		assert.match(badRepoSettings({ ...S, deploy: 1 }) ?? "", /Deploy script/);
		assert.ok(badRepoSettings(null));
	});

	test("a signed config checks out against the signing key and the row as signed", async () => {
		const key = await generateSigningKey();
		const pub = await importPublicKey(key.pub);
		const lookup = (kid: string) => (kid === key.kid ? pub : undefined);
		const config = await signRepoConfig(key, S);
		assert.ok(isRepoConfig(config));
		assert.deepEqual(await checkRepoConfig({ ...S, config }, lookup), {
			ok: true,
			signedAt: config.ts,
			settings: S,
		});
		const changed = await checkRepoConfig(
			{ ...S, deploy: "rm -rf ~", config },
			lookup,
		);
		assert.equal(changed.ok, false);
		assert.ok(!changed.ok && changed.reason === "signature");
		assert.match(!changed.ok ? changed.error : "", /deploy changed/);
		const stranger = await checkRepoConfig({ ...S, config }, () => undefined);
		assert.ok(!stranger.ok && /does not know/.test(stranger.error));
		const forged = await checkRepoConfig(
			{
				...S,
				deploy: "x",
				config: { ...config, body: { ...config.body, deploy: "x" } },
			},
			lookup,
		);
		assert.ok(!forged.ok && /bad signature/.test(forged.error));
	});

	test("Deploy on is part of what is signed; settings without it stay as before (FOX-347)", async () => {
		const key = await generateSigningKey();
		const pub = await importPublicKey(key.pub);
		const lookup = () => pub;
		assert.match(badRepoSettings({ ...S, deployOn: "rho" }) ?? "", /Deploy on/);
		const rho = { id: "rho", pub: "rho-key" };
		const plain = await signRepoConfig(key, S);
		assert.equal("deployOn" in plain.body, false);
		const config = await signRepoConfig(key, { ...S, deployOn: rho });
		assert.ok(isRepoConfig(config));
		assert.deepEqual(await checkRepoConfig({ ...S, config }, lookup), {
			ok: true,
			signedAt: config.ts,
			settings: { ...S, deployOn: rho },
		});
		const { deployOn: _, ...without } = config.body;
		for (const body of [
			{ ...config.body, deployOn: { ...rho, pub: "nova-key" } },
			{ ...config.body, deployOn: "rho" },
			{ ...plain.body, deployOn: 1 },
			without,
		]) {
			const r = await checkRepoConfig(
				{ ...S, config: { ...config, body } as typeof config },
				lookup,
			);
			assert.ok(!r.ok && r.reason === "signature", JSON.stringify(body));
		}
	});

	test("no config is unsigned; a malformed one fails the signature check", async () => {
		const none = await checkRepoConfig(S, () => undefined);
		assert.ok(!none.ok && none.reason === "unsigned");
		assert.match(!none.ok ? none.error : "", /other-repo.*not signed/);
		const key = await generateSigningKey();
		const config = await signRepoConfig(key, S);
		const extra = { ...config, body: { ...config.body, more: 1 } };
		assert.equal(isRepoConfig(extra), false);
		assert.equal(isRepoConfig({ ...config, type: "other" }), false);
		const bad = await checkRepoConfig(
			{ ...S, config: extra as unknown as typeof config },
			() => undefined,
		);
		assert.ok(!bad.ok && bad.reason === "signature");
	});
});
