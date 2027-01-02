/**
 * FOX-419: what the reports API gives, and to whom: only the files the list
 * names, only to the owner.
 */
import assert from "node:assert/strict";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { describe, type TestContext, test } from "node:test";
import type { ReportList } from "@fox/shared";
import { generateKeyPair, SignJWT } from "jose";
import { jwt, OWNER, ownerHeaders, TEAM } from "./fixtures/access.ts";
import { startHub } from "./fixtures/hub.ts";
import {
	REPORTS_API,
	reportsFolder,
	reportsHubOption,
	reportsPut,
} from "./fixtures/reports.ts";
import { putFile } from "./fixtures/util.ts";

/** One report, one fixed page, and files holding `decoy` the hub must not give. */
async function withDecoys() {
	const dir = await reportsFolder();
	await reportsPut(dir, "garden", "2026-05-01", "the real report");
	await reportsPut(dir, "garden", "glossary", "the real page");
	for (const file of [
		"reports/garden/notes.txt",
		"reports/garden/2026-05-02.json",
		"reports/garden/nested/2026-05-03.md",
		"reports/2026-05-04.md",
		"reports/loose.md",
		"beside/2026-05-05.md",
		"beside.md",
	])
		await putFile(join(dirname(dir), file), `decoy ${file}`);
	return dir;
}

async function decoyHub(t: TestContext) {
	const hub = await startHub(reportsHubOption(await withDecoys()));
	t.after(() => {
		hub.made.close();
		hub.server.close();
	});
	return hub;
}

/** GET with `path` sent as it is: fetch would resolve its `..` first. */
const rawGet = (port: number, path: string, headers: Record<string, string>) =>
	new Promise<{ status: number; text: string }>((resolve, reject) => {
		request({ host: "127.0.0.1", port, path, headers }, async (res) => {
			let text = "";
			for await (const chunk of res) text += chunk;
			resolve({ status: res.statusCode ?? 0, text });
		})
			.on("error", reject)
			.end();
	});

describe("the reports API (FOX-419)", () => {
	test("the API lists and gives the report and the page only, whatever the path, also with .. in it [FOX-419 AC6]", async (t) => {
		const { port } = await decoyHub(t);
		const owner = await ownerHeaders();
		const list = await rawGet(port, REPORTS_API, owner);
		assert.equal(list.status, 200, `GET ${REPORTS_API}: ${list.text}`);
		assert.deepEqual(JSON.parse(list.text) as ReportList, {
			reports: [{ source: "garden", date: "2026-05-01" }],
			pages: [{ source: "garden", name: "glossary" }],
		});
		for (const [name, text] of [
			["2026-05-01", "the real report"],
			["glossary", "the real page"],
		]) {
			const got = await rawGet(port, `${REPORTS_API}/garden/${name}`, owner);
			assert.equal(got.status, 200, got.text);
			assert.deepEqual(JSON.parse(got.text), { text });
		}
		for (const path of [
			"garden/notes",
			"garden/notes.txt",
			"garden/2026-05-02",
			"garden/2026-05-02.json",
			"garden/2026-05-03",
			"garden/nested/2026-05-03",
			"garden/nested%2F2026-05-03",
			"garden/..%2F2026-05-04",
			"garden/..%2Floose",
			"garden/..%2F..%2Fbeside%2F2026-05-05",
			"garden/%2e%2e%2f%2e%2e%2fbeside",
			"garden/..%252F2026-05-04",
			"garden/..%5C2026-05-04",
			"garden/../loose",
			"garden/../../beside/2026-05-05",
			"../beside/2026-05-05",
			"./2026-05-04",
			"%2e/2026-05-04",
			"%2e%2e/beside",
			"..%2Fbeside/2026-05-05",
			"loose",
			"2026-05-04",
			"nowhere/2026-05-01",
		]) {
			const got = await rawGet(port, `${REPORTS_API}/${path}`, owner);
			assert.ok(
				got.status >= 400 && got.status < 500,
				`${path}: ${got.status} ${got.text}`,
			);
			assert.doesNotMatch(got.text, /decoy/, path);
		}
	});

	const bearer = (token: string) => ({ "Cf-Access-Jwt-Assertion": token });
	/** The owner's claims signed with a key that is not Access's. */
	const forged = async () =>
		new SignJWT({ email: OWNER })
			.setProtectedHeader({ alg: "RS256" })
			.setIssuer(TEAM)
			.setAudience("aud-admin")
			.setIssuedAt()
			.setExpirationTime("1h")
			.sign((await generateKeyPair("RS256")).privateKey);

	test("anyone but the owner is refused, with nothing of a report in the answer [FOX-419 AC6]", async (t) => {
		const { port } = await decoyHub(t);
		const paths = [
			REPORTS_API,
			`${REPORTS_API}/garden/2026-05-01`,
			`${REPORTS_API}/garden/glossary`,
		];
		for (const path of paths) {
			const got = await rawGet(port, path, await ownerHeaders());
			assert.equal(got.status, 200, `the owner gets ${path}: ${got.text}`);
		}
		const callers: Record<string, Record<string, string>> = {
			"no credentials": {},
			"a made-up token": bearer("not.a.jwt"),
			"a token signed by another key": bearer(await forged()),
			"an expired owner token": await ownerHeaders(-3600),
			"an owner token of the other Access app": bearer(
				await jwt({ email: OWNER }, "aud-hub"),
			),
			"somebody not listed": bearer(
				await jwt({ email: "else@example.com" }, "aud-admin"),
			),
			"a runner's token": bearer(
				await jwt({ common_name: "runner.access" }, "aud-runner"),
			),
		};
		for (const [who, headers] of Object.entries(callers))
			for (const path of paths) {
				const got = await rawGet(port, path, headers);
				assert.ok(
					[401, 403].includes(got.status),
					`${who}, ${path}: ${got.status}`,
				);
				assert.doesNotMatch(got.text, /garden|glossary|the real/, who);
			}
	});
});
