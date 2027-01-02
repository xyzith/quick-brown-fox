import assert from "node:assert/strict";
import { after, before, describe, mock, test } from "node:test";
import { generateSigningKey, signAuthorization } from "@fox/shared";
import { type CryptoKey, generateKeyPair, SignJWT } from "jose";
import { TEST_REPOS } from "../../shared/test/fixtures/repos.ts";
import { createApp } from "../src/app.ts";
import { TicketStore } from "../src/tickets.ts";

const TEAM = "https://example-team.cloudflareaccess.com";
const OWNER = "owner@example.com";
const STRANGER = "stranger@example.com";

let key: CryptoKey;
let made: ReturnType<typeof createApp>;
let app: ReturnType<typeof createApp>["app"];

before(async () => {
	const pair = await generateKeyPair("RS256");
	key = pair.privateKey;
	made = createApp({
		config: {
			issuer: TEAM,
			aud: { hub: "aud-hub", admin: "aud-admin" },
			owners: [OWNER],
		},
		accessKey: pair.publicKey,
		tickets: new TicketStore(":memory:", undefined, TEST_REPOS),
	});
	app = made.app;
});

after(() => made.close());

async function call(
	method: string,
	path: string,
	body?: unknown,
	o: { email?: string; aud?: string; csrf?: boolean; etag?: string } = {},
) {
	const now = Math.floor(Date.now() / 1000);
	const jwt = await new SignJWT({ email: o.email ?? OWNER })
		.setProtectedHeader({ alg: "RS256" })
		.setIssuer(TEAM)
		.setAudience(o.aud ?? "aud-admin")
		.setIssuedAt(now)
		.setExpirationTime(now + 600)
		.sign(key);
	const headers: Record<string, string> = { "Cf-Access-Jwt-Assertion": jwt };
	if (body !== undefined) headers["Content-Type"] = "application/json";
	if (o.csrf !== false) headers["X-Fox"] = "1";
	if (o.etag) headers["If-None-Match"] = o.etag;
	return app.request(`/admin/api/tickets${path}`, {
		method,
		headers,
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}

const spec = {
	title: "Dark mode",
	repo: "fox",
	story: "story",
	acceptance: ["a", "b"],
};

describe("ticket API", () => {
	test("create, list, get, edit, approve", async () => {
		const res = await call("POST", "", spec);
		assert.equal(res.status, 201);
		const { ticket } = await res.json();
		assert.equal(ticket.status, "draft");
		assert.equal(ticket.weight, "light");
		const list = await (await call("GET", "")).json();
		assert.equal(list.tickets.length, 1);
		assert.equal("story" in list.tickets[0], false);
		const found = await (await call("GET", "/search?q=STORY")).json();
		assert.deepEqual(found, { ids: [ticket.id], commit: [] });
		const all = await (await call("GET", "/followups")).json();
		assert.deepEqual(all, { followups: [] });
		const got = await (await call("GET", `/${ticket.id}`)).json();
		assert.equal(got.events[0].kind, "created");
		const edited = await call("PUT", `/${ticket.id}`, { ...spec, title: "T2" });
		assert.equal((await edited.json()).ticket.title, "T2");
		const unsigned = await call("POST", `/${ticket.id}/status`, {
			to: "ready",
		});
		assert.equal(unsigned.status, 400);
		assert.match((await unsigned.json()).error, /signed start authorization/);
		const now = (await (await call("GET", `/${ticket.id}`)).json()).ticket;
		const authorization = await signAuthorization(
			await generateSigningKey(),
			now,
		);
		const ready = await call("POST", `/${ticket.id}/status`, {
			to: "ready",
			authorization,
		});
		const approved = (await ready.json()).ticket;
		assert.equal(approved.status, "ready");
		assert.deepEqual(approved.authorization, authorization);
		const refused = await call("PUT", `/${ticket.id}`, spec);
		assert.equal(refused.status, 400);
		assert.match((await refused.json()).error, /back to draft/);
	});

	test("an unchanged ticket is not sent again, a changed one is", async () => {
		const { ticket } = await (await call("POST", "", spec)).json();
		const path = `/${ticket.id}`;
		const etag = (await call("GET", path)).headers.get("ETag") ?? "";
		assert.ok(etag);
		const same = await call("GET", path, undefined, { etag });
		assert.equal(same.status, 304);
		assert.equal(await same.text(), "");
		assert.ok(same.headers.get("X-Fox-Version"), "a deploy still shows");
		const stranger = { etag, email: STRANGER };
		assert.equal((await call("GET", path, undefined, stranger)).status, 403);
		await call("PUT", path, { ...spec, title: "T2" });
		const now = await call("GET", path, undefined, { etag });
		assert.equal(now.status, 200);
		assert.equal((await now.json()).ticket.title, "T2");
	});

	test("a runner's cost is told to the pages only when cost or usage changed (FOX-298)", async () => {
		const { ticket } = await (await call("POST", "", spec)).json();
		const { relay } = made;
		const told = mock.method(relay, "ticketChanged");
		const tokens = (n: number) => ({
			input: n,
			cacheWrite: n,
			cacheRead: n,
			output: n,
		});
		/** How many notices one cost report makes. */
		const notices = (usd: number, n: number) => {
			told.mock.resetCalls();
			relay.onTicket?.(
				{
					t: "ticket",
					rid: "r1",
					session: "runner",
					ticket: ticket.id,
					op: "cost",
					args: { usd, tokens: tokens(n), sessions: [] },
				},
				"nova",
			);
			return told.mock.callCount();
		};
		assert.equal(notices(0.5, 1), 1, "the first report");
		assert.equal(notices(0.5, 1), 0, "the same again, as on a reconnect");
		assert.equal(notices(0.75, 1), 1, "another cost");
		assert.equal(notices(0.75, 2), 1, "other tokens alone");
		told.mock.restore();
	});

	test("writes need X-Fox; bad input is a 400; unknown is a 404", async () => {
		assert.equal((await call("POST", "", spec, { csrf: false })).status, 403);
		assert.equal((await call("POST", "", { ...spec, repo: "x" })).status, 400);
		const off = await call("POST", "", { ...spec, repo: "/srv/x" });
		assert.equal(off.status, 400);
		assert.match((await off.json()).error, /not on the repo list/);
		assert.equal((await call("GET", "/999")).status, 404);
		assert.equal((await call("GET", "/abc")).status, 400);
		const bad = await call("POST", "/1/decisions/D1", { review: "maybe" });
		assert.equal(bad.status, 400);
	});

	test("priority: default medium, set on create/edit, changed in any status; anything else is a 400", async () => {
		const { ticket } = await (await call("POST", "", spec)).json();
		assert.equal(ticket.priority, "medium");
		const high = await (
			await call("POST", "", { ...spec, priority: "high" })
		).json();
		assert.equal(high.ticket.priority, "high");
		const set = await call("POST", `/${ticket.id}/priority`, {
			priority: "low",
		});
		assert.equal(set.status, 200);
		assert.equal((await set.json()).ticket.priority, "low");
		const got = await (await call("GET", `/${ticket.id}`)).json();
		assert.equal(got.events.at(-1).kind, "priority");
		for (const bad of ["urgent", "", 1, null, "High"]) {
			const r = await call("POST", `/${ticket.id}/priority`, { priority: bad });
			assert.equal(r.status, 400, String(bad));
			assert.match((await r.json()).error, /priority/);
		}
		assert.equal(
			(await call("POST", "", { ...spec, priority: "urgent" })).status,
			400,
		);
		assert.equal(
			(await call("PUT", `/${ticket.id}`, { ...spec, priority: "x" })).status,
			400,
		);
		assert.equal(
			(
				await call(
					"POST",
					`/${ticket.id}/priority`,
					{ priority: "high" },
					{
						csrf: false,
					},
				)
			).status,
			403,
		);
	});

	test("dependsOn: set on create and with POST /:id/depends; unknown, self and loops are 400s that say why", async () => {
		const a = (await (await call("POST", "", spec)).json()).ticket;
		const b = (
			await (await call("POST", "", { ...spec, dependsOn: [a.id] })).json()
		).ticket;
		assert.deepEqual(b.dependsOn, [a.id]);
		const missing = await call("POST", "", { ...spec, dependsOn: [9999] });
		assert.equal(missing.status, 400);
		assert.match(
			(await missing.json()).error,
			/Prerequisite FOX-9999 does not exist/,
		);
		const self = await call("POST", `/${a.id}/depends`, { dependsOn: [a.id] });
		assert.equal(self.status, 400);
		assert.match((await self.json()).error, /cannot depend on itself/);
		const loop = await call("POST", `/${a.id}/depends`, { dependsOn: [b.id] });
		assert.equal(loop.status, 400);
		assert.match((await loop.json()).error, /would make a loop/);
		const clear = await call("POST", `/${b.id}/depends`, { dependsOn: [] });
		assert.equal(clear.status, 200);
		assert.deepEqual((await clear.json()).ticket.dependsOn, []);
		assert.equal(
			(
				await call(
					"POST",
					`/${b.id}/depends`,
					{ dependsOn: [a.id] },
					{ csrf: false },
				)
			).status,
			403,
		);
	});

	test("owner and the admin app only", async () => {
		assert.equal(
			(await call("GET", "", undefined, { email: STRANGER })).status,
			403,
		);
		assert.equal(
			(await call("GET", "", undefined, { aud: "aud-hub" })).status,
			403,
		);
	});
});
