import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Hono } from "hono";
import { type CryptoKey, generateKeyPair, SignJWT } from "jose";
import { accessAuth, RUNNER_WS_PATH } from "../src/access.ts";
import { createApp } from "../src/app.ts";
import type { HubConfig } from "../src/config.ts";

const TEAM = "https://example-team.cloudflareaccess.com";
const AUD_HUB = "aud-hub";
const AUD_ADMIN = "aud-admin";
const AUD_RUNNER = "aud-runner";
const RUNNER_CN = "runner-client-id.access";
const RHO_CN = "rho-runner-client-id.access";
const OWNER = "owner@example.com";
const STRANGER = "stranger@example.com";

let key: CryptoKey;
let pubKey: CryptoKey;
let otherKey: CryptoKey;
let made: ReturnType<typeof createApp>;
let noRunner: ReturnType<typeof createApp>;
let app: ReturnType<typeof createApp>["app"];
let noRunnerApp: ReturnType<typeof createApp>["app"];

before(async () => {
	const pair = await generateKeyPair("RS256");
	key = pair.privateKey;
	pubKey = pair.publicKey;
	otherKey = (await generateKeyPair("RS256")).privateKey;
	const config: HubConfig = {
		issuer: TEAM,
		aud: { hub: AUD_HUB, admin: AUD_ADMIN },
		owners: [OWNER],
		runner: { aud: AUD_RUNNER },
	};
	made = createApp({ config, accessKey: pair.publicKey });
	app = made.app;
	noRunner = createApp({
		config: { ...config, runner: undefined },
		accessKey: pair.publicKey,
	});
	noRunnerApp = noRunner.app;
});

after(() => {
	made.close();
	noRunner.close();
});

type Claims = {
	email?: string;
	common_name?: string;
	aud?: string;
	iss?: string;
	exp?: number;
};

function sign(claims: Claims = {}, signingKey = key) {
	const now = Math.floor(Date.now() / 1000);
	const c = {
		email: OWNER,
		aud: AUD_HUB,
		iss: TEAM,
		exp: now + 600,
		...claims,
	};
	const extra: Record<string, string> = {};
	if (c.email !== undefined) extra.email = c.email;
	if (c.common_name !== undefined) extra.common_name = c.common_name;
	const jwt = new SignJWT(extra)
		.setProtectedHeader({ alg: "RS256" })
		.setIssuedAt(now - 10)
		.setIssuer(c.iss)
		.setAudience(c.aud)
		.setExpirationTime(c.exp);
	return jwt.sign(signingKey);
}

async function get(path: string, token?: string, target = app) {
	const headers: Record<string, string> = {};
	if (token) headers["Cf-Access-Jwt-Assertion"] = token;
	return target.request(path, { headers });
}

/** A Cloudflare service token: no email, common_name = client id. */
function serviceToken(commonName = RUNNER_CN, aud = AUD_RUNNER) {
	return sign({ email: undefined, common_name: commonName, aud });
}

/** Auth passed: the route was reached (a plain GET on a WS route is not an upgrade). */
function passedAuth(status: number) {
	return status !== 401 && status !== 403;
}

describe("Access JWT", () => {
	test("missing header is 401", async () => {
		assert.equal((await get("/")).status, 401);
	});

	test("garbage token is 401", async () => {
		assert.equal((await get("/", "not.a.jwt")).status, 401);
	});

	test("expired token is 401", async () => {
		const t = await sign({ exp: Math.floor(Date.now() / 1000) - 120 });
		assert.equal((await get("/", t)).status, 401);
	});

	test("wrong aud is 401", async () => {
		assert.equal(
			(await get("/", await sign({ aud: "someone-else" }))).status,
			401,
		);
	});

	test("wrong iss is 401", async () => {
		const t = await sign({ iss: "https://evil.cloudflareaccess.com" });
		assert.equal((await get("/", t)).status, 401);
	});

	test("signature from another key is 401", async () => {
		assert.equal((await get("/", await sign({}, otherKey))).status, 401);
	});

	test("token without email is 403", async () => {
		assert.equal(
			(await get("/", await sign({ email: undefined }))).status,
			403,
		);
	});

	test("valid token but email not in OWNER_EMAILS is 403", async () => {
		const t = await sign({ email: "stranger@example.com" });
		assert.equal((await get("/", t)).status, 403);
	});

	test("email match ignores case", async () => {
		const res = await get("/", await sign({ email: "Owner@Example.com" }));
		assert.equal(res.status, 200);
	});
});

describe("pages", () => {
	test("/ is only the title, without the email", async () => {
		const res = await get("/", await sign({}));
		assert.equal(res.status, 200);
		const body = await res.text();
		assert.match(body, /<h1>Quick Brown Fox<\/h1>/);
		assert.doesNotMatch(body, /owner@example\.com/);
	});

	test("/admin with admin aud and owner is 200", async () => {
		const res = await get("/admin", await sign({ aud: AUD_ADMIN }));
		assert.equal(res.status, 200);
	});

	test("/admin/sub path is guarded too", async () => {
		const t = await sign({ aud: AUD_HUB });
		assert.equal((await get("/admin/anything", t)).status, 403);
	});

	test("/admin with hub aud is 403 even for owner", async () => {
		const res = await get("/admin", await sign({ aud: AUD_HUB }));
		assert.equal(res.status, 403);
	});

	test("/admin with admin aud but not on the list is 403", async () => {
		const res = await get(
			"/admin",
			await sign({ email: STRANGER, aud: AUD_ADMIN }),
		);
		assert.equal(res.status, 403);
	});

	test("/admin without token is 401", async () => {
		assert.equal((await get("/admin")).status, 401);
	});
});

describe("runner service token", () => {
	test("reaches /runner/ws", async () => {
		const res = await get("/runner/ws", await serviceToken());
		assert.ok(passedAuth(res.status), `status ${res.status}`);
	});

	test("any common_name on the runner app gets to the handshake", async () => {
		for (const cn of [RUNNER_CN, RHO_CN, "someone-else.access"]) {
			const res = await get("/runner/ws", await serviceToken(cn));
			assert.ok(passedAuth(res.status), `${cn}: status ${res.status}`);
		}
	});

	test("cannot reach user pages", async () => {
		const t = await serviceToken();
		for (const path of ["/", "/admin", "/admin/ws", "/runner/ws/", "/runner"]) {
			assert.equal((await get(path, t)).status, 403, path);
		}
	});

	test("an email on a runner-aud token does not turn it into a user", async () => {
		const t = await sign({
			email: OWNER,
			common_name: RUNNER_CN,
			aud: AUD_RUNNER,
		});
		assert.equal((await get("/", t)).status, 403);
	});

	test("runner-aud token is 401 when no runner is configured", async () => {
		const res = await get("/runner/ws", await serviceToken(), noRunnerApp);
		assert.equal(res.status, 401);
	});

	test("user tokens cannot reach /runner/ws", async () => {
		for (const aud of [AUD_HUB, AUD_ADMIN]) {
			assert.equal(
				(await get("/runner/ws", await sign({ aud }))).status,
				403,
				aud,
			);
		}
	});
});

describe("runner identity is not the token", () => {
	test("accessAuth sets only the CN; no slot comes from it", async () => {
		const config: HubConfig = {
			issuer: TEAM,
			aud: { hub: AUD_HUB, admin: AUD_ADMIN },
			owners: [OWNER],
			runner: { aud: AUD_RUNNER },
		};
		const a = new Hono();
		a.use("*", accessAuth(config, pubKey));
		a.get(RUNNER_WS_PATH, (c) => c.json(c.get("service")));
		for (const cn of [RUNNER_CN, RHO_CN, "x"]) {
			const res = await get("/runner/ws", await serviceToken(cn), a);
			assert.deepEqual(await res.json(), { commonName: cn });
		}
		// A runner token on a user page is still 403.
		assert.equal((await get("/", await serviceToken(RHO_CN), a)).status, 403);
	});
});

describe("/admin/api/runners", () => {
	test("owner via admin app only; writes need X-Fox", async () => {
		const owner = await sign({ aud: AUD_ADMIN });
		const res = await get("/admin/api/runners", owner);
		assert.equal(res.status, 200);
		assert.deepEqual(await res.json(), {
			pending: [],
			paired: [],
			order: [],
			agentOrder: [],
			limits: {},
			testLimits: {},
			caps: {},
			repoOff: {},
			agents: {},
		});
		assert.equal(
			(await get("/admin/api/runners", await sign({ aud: AUD_HUB }))).status,
			403,
		);
		assert.equal(
			(
				await get(
					"/admin/api/runners",
					await sign({ email: STRANGER, aud: AUD_ADMIN }),
				)
			).status,
			403,
		);
		assert.equal(
			(await get("/admin/api/runners", await serviceToken())).status,
			403,
		);
		const post = (headers: Record<string, string>) =>
			app.request("/admin/api/runners/AAAA/approve", {
				method: "POST",
				headers: { "Cf-Access-Jwt-Assertion": owner, ...headers },
				body: JSON.stringify({ name: "x" }),
			});
		assert.equal((await post({})).status, 403);
		const r = await post({ "X-Fox": "1" });
		assert.equal(r.status, 400, "no such pending runner");
		const del = await app.request("/admin/api/runners/AAAA", {
			method: "DELETE",
			headers: { "Cf-Access-Jwt-Assertion": owner },
		});
		assert.equal(del.status, 403);
		// The runner order (#44): a write like the others.
		const put = (headers: Record<string, string>, order: unknown) =>
			app.request("/admin/api/runners/order", {
				method: "PUT",
				headers: { "Cf-Access-Jwt-Assertion": owner, ...headers },
				body: JSON.stringify({ order }),
			});
		assert.equal((await put({}, [])).status, 403);
		// FOX-106: runner ids, each once; none paired here, so none listed.
		assert.equal((await put({ "X-Fox": "1" }, ["rho", "rho"])).status, 400);
		const ok = await put({ "X-Fox": "1" }, ["rho", "nova"]);
		assert.equal(ok.status, 200);
		assert.deepEqual(await ok.json(), { order: [] });
		const stranger = await app.request("/admin/api/runners/order", {
			method: "PUT",
			headers: {
				"Cf-Access-Jwt-Assertion": await sign({
					email: STRANGER,
					aud: AUD_ADMIN,
				}),
				"X-Fox": "1",
			},
			body: JSON.stringify({ order: ["nova", "rho"] }),
		});
		assert.equal(stranger.status, 403);
		// The agent order (FOX-178): the same gate; agents, each once.
		const agents = (headers: Record<string, string>, order: unknown) =>
			app.request("/admin/api/runners/agent-order", {
				method: "PUT",
				headers: { "Cf-Access-Jwt-Assertion": owner, ...headers },
				body: JSON.stringify({ order }),
			});
		const a = { runner: "nova", agent: "claude" };
		assert.equal((await agents({}, [a])).status, 403);
		assert.equal((await agents({ "X-Fox": "1" }, [a, a])).status, 400);
		assert.equal((await agents({ "X-Fox": "1" }, [a])).status, 200);
		// An account's stop thresholds (FOX-197): the same gate; no such agent here.
		const stop = (headers: Record<string, string>) =>
			app.request("/admin/api/runners/nova/agents/claude/thresholds", {
				method: "PUT",
				headers: { "Cf-Access-Jwt-Assertion": owner, ...headers },
				body: JSON.stringify({ five_hour: 95, seven_day: 97 }),
			});
		assert.equal((await stop({})).status, 403);
		assert.equal((await stop({ "X-Fox": "1" })).status, 400);
		// An account's 5-hour total (FOX-196): the same gate.
		const total = (headers: Record<string, string>) =>
			app.request("/admin/api/runners/nova/agents/claude/total", {
				method: "PUT",
				headers: { "Cf-Access-Jwt-Assertion": owner, ...headers },
				body: JSON.stringify({ total: 40 }),
			});
		assert.equal((await total({})).status, 403);
		assert.equal((await total({ "X-Fox": "1" })).status, 400);
		// Per-runner limits (#54): the same gate; 1–5 whole numbers only.
		const limits = (headers: Record<string, string>, l: unknown) =>
			app.request("/admin/api/runners/limits", {
				method: "PUT",
				headers: { "Cf-Access-Jwt-Assertion": owner, ...headers },
				body: JSON.stringify({ limits: l }),
			});
		assert.equal((await limits({}, { nova: 2, rho: 2 })).status, 403);
		for (const bad of [
			{ nova: 0, rho: 1 },
			{ nova: 6, rho: 1 },
		])
			assert.equal((await limits({ "X-Fox": "1" }, bad)).status, 400);
		// FOX-106: kept for runners paired later; none paired here, none listed.
		const set = await limits({ "X-Fox": "1" }, { nova: 2, rho: 2 });
		assert.deepEqual(await set.json(), { limits: {} });
	});
});

describe("/admin/ws", () => {
	test("owner via admin app reaches it", async () => {
		const res = await get("/admin/ws", await sign({ aud: AUD_ADMIN }));
		assert.ok(passedAuth(res.status), `status ${res.status}`);
	});

	test("hub app or not on the list is 403", async () => {
		assert.equal(
			(await get("/admin/ws", await sign({ aud: AUD_HUB }))).status,
			403,
		);
		const stranger = await sign({ email: STRANGER, aud: AUD_ADMIN });
		assert.equal((await get("/admin/ws", stranger)).status, 403);
	});
});
