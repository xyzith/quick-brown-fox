/**
 * FOX-281: the hub listens on loopback only, whatever its env file says. The
 * real hub process, in a home of its own.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { OWNER, TEAM } from "./fixtures/access.ts";
import { listeningPort } from "./fixtures/public.ts";
import { startIn } from "./fixtures/rename.ts";

let tmp: string;
before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "public-host-"));
});
after(() => rm(tmp, { recursive: true, force: true }));

const startWith = async (HOST: string) =>
	startIn(
		await mkdtemp(join(tmp, "home-")),
		"hub/src/server.ts",
		[],
		{
			OWNER_EMAILS: OWNER,
			ACCESS_TEAM_DOMAIN: TEAM,
			ACCESS_AUD_HUB: "aud-hub",
			ACCESS_AUD_ADMIN: "aud-admin",
			HOST,
			PORT: "0",
		},
		(out) => listeningPort(out) !== undefined,
	);

// 192.0.2.0/24 is for documentation: it stands for the machine's own address.
for (const host of ["0.0.0.0", "::", "192.0.2.10"])
	test(`with HOST=${host} the hub ends without listening, and its error names HOST [FOX-281 AC6]`, async () => {
		const s = await startWith(host);
		await s.stop();
		assert.equal(listeningPort(s.out()), undefined, `it listened:\n${s.out()}`);
		assert.ok(s.exit, `it ends by itself with an error (exit ${s.exit})`);
		// The variable, not some part of a word or of a stack trace's address.
		assert.match(s.out(), /\bHOST\b/, "the error names HOST");
		assert.ok(s.out().includes(host), `the error has the value:\n${s.out()}`);
	});

test("with HOST=127.0.0.1, localhost or ::1 the hub listens [FOX-281 AC6]", async (t) => {
	const hosts = ["127.0.0.1", "localhost"];
	const v6 = Object.values(networkInterfaces())
		.flat()
		.some((a) => a?.address === "::1");
	if (v6) hosts.push("::1");
	else t.diagnostic("no IPv6 loopback on this machine: ::1 not tried");
	for (const host of hosts) {
		const s = await startWith(host);
		await s.stop();
		assert.equal(s.exit, undefined, `HOST=${host} ended:\n${s.out()}`);
	}
});
