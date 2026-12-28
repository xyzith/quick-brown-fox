import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { type CryptoKey, generateKeyPair, SignJWT } from "jose";
import { createApp } from "../src/app.ts";

const TEAM = "https://example-team.cloudflareaccess.com";
const OWNER = "owner@example.com";
const STRANGER = "stranger@example.com";

let key: CryptoKey;
let tmp: string;
let made: ReturnType<typeof createApp>;
let app: ReturnType<typeof createApp>["app"];

before(async () => {
	const pair = await generateKeyPair("RS256");
	key = pair.privateKey;
	tmp = await mkdtemp(join(tmpdir(), "fox-web-"));
	await mkdir(join(tmp, "dist/hub/web/src"), { recursive: true });
	await writeFile(join(tmp, "dist/hub/web/src/app.js"), "export {};\n");
	await mkdir(join(tmp, "assets"));
	await writeFile(join(tmp, "assets/app.css"), "body{}\n");
	await writeFile(join(tmp, "secret.txt"), "nope\n");
	made = createApp({
		config: {
			issuer: TEAM,
			aud: { hub: "aud-hub", admin: "aud-admin" },
			owners: [OWNER],
		},
		accessKey: pair.publicKey,
		web: { distDir: join(tmp, "dist"), assetsDir: join(tmp, "assets") },
	});
	app = made.app;
});

after(() => {
	made.close();
	return rm(tmp, { recursive: true, force: true });
});

async function get(path: string, email = OWNER, aud = "aud-admin") {
	const now = Math.floor(Date.now() / 1000);
	const jwt = await new SignJWT({ email })
		.setProtectedHeader({ alg: "RS256" })
		.setIssuer(TEAM)
		.setAudience(aud)
		.setIssuedAt(now)
		.setExpirationTime(now + 600)
		.sign(key);
	return app.request(path, { headers: { "Cf-Access-Jwt-Assertion": jwt } });
}

describe("/admin web app", () => {
	test("page loads the module and stylesheet under a strict CSP", async () => {
		const res = await get("/admin");
		assert.equal(res.status, 200);
		const body = await res.text();
		assert.match(body, /<fox-app>/);
		assert.match(
			body,
			/<script type="module" src="\/admin\/static\/[a-z0-9]+\/hub\/web\/src\/app\.js">/,
		);
		assert.match(body, /href="\/admin\/assets\/[a-z0-9]+\/app\.css"/);
		const csp = res.headers.get("content-security-policy") ?? "";
		assert.match(csp, /default-src 'self'/);
		assert.match(csp, /frame-ancestors 'none'/);
		// FOX-53: the renewal iframe and Access's redirects on its way.
		assert.match(csp, new RegExp(`frame-src 'self' ${TEAM}(;|$)`));
		assert.doesNotMatch(csp, /unsafe-inline/);
		assert.equal(res.headers.get("cache-control"), "no-cache");
	});

	test("/admin/renew is a bare page only our own page may frame, never cached (#53)", async () => {
		const res = await get("/admin/renew");
		assert.equal(res.status, 200);
		const csp = res.headers.get("content-security-policy") ?? "";
		assert.match(csp, /default-src 'none'/);
		assert.match(csp, /frame-ancestors 'self'/);
		assert.equal(res.headers.get("cache-control"), "no-store");
		assert.doesNotMatch(await res.text(), /<script/);
		assert.equal((await get("/admin/renew", OWNER, "aud-hub")).status, 403);
	});

	test("asset URLs change when the build changes (CDN may rewrite cache headers)", async () => {
		const v1 = /static\/([a-z0-9]+)\//.exec(
			await (await get("/admin")).text(),
		)?.[1];
		const later = new Date(Date.now() + 60_000);
		await utimes(join(tmp, "dist/hub/web/src/app.js"), later, later);
		const v2 = /static\/([a-z0-9]+)\//.exec(
			await (await get("/admin")).text(),
		)?.[1];
		assert.ok(v1 && v2);
		assert.notEqual(v1, v2);
	});

	test("versioned JS and assets are served and cached for good", async () => {
		const js = await get("/admin/static/abc123/hub/web/src/app.js");
		assert.equal(js.status, 200);
		assert.match(js.headers.get("content-type") ?? "", /javascript/);
		assert.match(js.headers.get("cache-control") ?? "", /immutable/);
		const css = await get("/admin/assets/abc123/app.css");
		assert.equal(css.status, 200);
		assert.match(css.headers.get("content-type") ?? "", /css/);
	});

	test("missing files are 404, traversal does not escape", async () => {
		assert.equal((await get("/admin/static/v1/nope.js")).status, 404);
		for (const p of [
			"/admin/static/../secret.txt",
			"/admin/static/%2e%2e/secret.txt",
			"/admin/assets/..%2fsecret.txt",
		]) {
			const res = await get(p);
			assert.notEqual(res.status, 200, p);
			assert.doesNotMatch(await res.text(), /nope/, p);
		}
	});

	test("static files are owner + admin app only", async () => {
		assert.equal(
			(await get("/admin/static/v1/hub/web/src/app.js", STRANGER)).status,
			403,
		);
		assert.equal(
			(await get("/admin/assets/v1/app.css", OWNER, "aud-hub")).status,
			403,
		);
	});
});
