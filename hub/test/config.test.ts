import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";

const base = {
	ACCESS_TEAM_DOMAIN: "https://example-team.cloudflareaccess.com/",
	ACCESS_AUD_HUB: "h",
	ACCESS_AUD_ADMIN: "a",
	OWNER_EMAILS: "Me@Example.com",
};

test("parses owners, lower-cases emails, strips trailing slash", () => {
	const c = loadConfig({
		...base,
		OWNER_EMAILS: "Me@Example.com, you@example.com",
	});
	assert.equal(c.issuer, "https://example-team.cloudflareaccess.com");
	assert.deepEqual(c.owners, ["me@example.com", "you@example.com"]);
	assert.equal(c.host, "127.0.0.1");
	assert.equal(c.port, 3010);
});

test("missing AUD throws", () => {
	assert.throws(
		() => loadConfig({ ...base, ACCESS_AUD_ADMIN: "" }),
		/ACCESS_AUD_ADMIN/,
	);
});

test("no owner throws", () => {
	assert.throws(
		() => loadConfig({ ...base, OWNER_EMAILS: "" }),
		/OWNER_EMAILS/,
	);
});

test("runner app: only ACCESS_AUD_RUNNER; an old RUNNER_TOKEN_CN only warns", () => {
	const warnings: string[] = [];
	const warn = (m: string) => warnings.push(m);
	assert.equal(loadConfig(base, warn).runner, undefined);
	assert.deepEqual(
		loadConfig({ ...base, ACCESS_AUD_RUNNER: "r" }, warn).runner,
		{
			aud: "r",
		},
	);
	assert.deepEqual(warnings, []);
	const c = loadConfig(
		{
			...base,
			ACCESS_AUD_RUNNER: "r",
			RUNNER_TOKEN_CN: "runner.access",
		},
		warn,
	);
	assert.deepEqual(c.runner, { aud: "r" }, "no CN in the config");
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /RUNNER_TOKEN_CN is no longer used/);
	// Even without the runner app: still starts, still only a warning.
	assert.equal(
		loadConfig({ ...base, RUNNER_TOKEN_CN: "x" }, warn).runner,
		undefined,
	);
});

test("HOST takes a loopback address only; anything else throws naming HOST (FOX-281)", () => {
	for (const HOST of ["127.0.0.1", "127.1.2.3", "::1", "localhost"])
		assert.equal(loadConfig({ ...base, HOST }).host, HOST);
	assert.equal(loadConfig({ ...base, HOST: " " }).host, "127.0.0.1");
	for (const HOST of [
		"0.0.0.0",
		"::",
		"192.0.2.7",
		"hub.example.com",
		"127.evil",
	])
		assert.throws(
			() => loadConfig({ ...base, HOST }),
			(e: Error) => e.message.includes(`HOST=${HOST}`),
			HOST,
		);
});
