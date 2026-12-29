/**
 * FOX-203: who may archive and unarchive a concept over the API. Each test has
 * its own hub. Helpers: `fixtures/concepts.ts`.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { jwt, ownerHeaders } from "./fixtures/access.ts";
import {
	conceptAdd,
	conceptApi,
	conceptGet,
	conceptList,
	conceptSetArchived,
} from "./fixtures/concepts.ts";
import { startHub } from "./fixtures/hub.ts";

describe("archive API access (FOX-203)", () => {
	const bearer = (token: string) => ({ "Cf-Access-Jwt-Assertion": token });
	const CALLERS: [string, () => Promise<Record<string, string>>][] = [
		["no credentials", async () => ({})],
		["a made-up token", async () => bearer("not.a.jwt")],
		["an expired owner token", async () => ownerHeaders(-3600)],
		[
			"somebody not listed",
			async () => bearer(await jwt({ email: "else@example.com" }, "aud-admin")),
		],
		[
			"a runner's token",
			async () =>
				bearer(await jwt({ common_name: "runner.access" }, "aud-runner")),
		],
	];

	for (const [who, headers] of CALLERS)
		test(`archive and unarchive as ${who}: refused, neither concept changes; the owner may [FOX-203 AC9]`, async (t) => {
			const hub = await startHub({});
			t.after(() => {
				hub.made.close();
				hub.server.close();
			});
			const { http } = hub;
			const active = await conceptAdd(http, "Active", "in the list");
			const { id } = await conceptAdd(http, "Put away", "archived");
			const away = await conceptSetArchived(http, id, true);
			for (const path of [`/${active.id}/archive`, `/${id}/unarchive`]) {
				const res = await conceptApi(
					http,
					"POST",
					path,
					undefined,
					await headers(),
				);
				assert.ok([401, 403].includes(res.status), `${path}: ${res.status}`);
			}
			assert.deepEqual(await conceptGet(http, active.id), active);
			assert.deepEqual(await conceptGet(http, id), away);
			assert.deepEqual(
				(await conceptList(http)).map((c) => [c.title, c.archived]).sort(),
				[
					["Active", false],
					["Put away", true],
				],
			);
			// The owner may: the refusals above are about who asks.
			await conceptSetArchived(http, active.id, true);
			await conceptSetArchived(http, id, false);
		});
});
