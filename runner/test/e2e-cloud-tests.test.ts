/**
 * FOX-322 end to end: the per-repo switch 「Run tests in the Claude cloud」 on
 * the Repos tab. World and assumed interfaces: fixtures/cloud-tests.ts.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, test } from "node:test";
import { buildWeb, closeBrowser, webDirs } from "./fixtures/browser.ts";
import {
	CLOUD_SWITCH,
	type CloudTestsWorld,
	cloudTestsWorld,
} from "./fixtures/cloud-tests.ts";
import { TOKEN } from "./fixtures/daily-cloud.ts";
import { waitFor } from "./fixtures/util.ts";

let tmp: string;
let web: Awaited<ReturnType<typeof webDirs>>;
let world: CloudTestsWorld | undefined;
let n = 0;

async function start() {
	world = await cloudTestsWorld({
		dir: join(tmp, `w${++n}`),
		web,
		repos: [{ name: "fox" }, { name: "rules" }],
	});
	return world;
}

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-cloud-tests-"));
	web = await webDirs();
	await buildWeb(web);
});
afterEach(async () => {
	await world?.close();
	world = undefined;
});
after(async () => {
	await closeBrowser();
	await rm(tmp, { recursive: true, force: true });
	await rm(web.distDir, { recursive: true, force: true });
});

test("the owner turns a repo's cloud switch on and reloads: it is still on, the other repos are as before, and the token is in no page and no hub response [FOX-322 AC1]", async () => {
	const w = await start();
	const was = await w.listed();
	const { page, errors } = await w.page();
	const seen: string[] = [];
	const reads: Promise<void>[] = [];
	page.on("response", (r) => {
		reads.push(
			r.text().then(
				(t) => void seen.push(t),
				() => {},
			),
		);
	});
	page.on("websocket", (s) =>
		s.on("framereceived", (f) => void seen.push(String(f.payload))),
	);
	const open = async (repo: string) => {
		await page.goto(`/admin#/repos/${repo}`);
		await page.locator("fox-repos h3", { hasText: repo }).waitFor();
		const box = page.getByRole("checkbox", { name: CLOUD_SWITCH });
		await box.waitFor({ timeout: 10_000 });
		return box;
	};

	const box = await open("fox");
	assert.equal(await box.isChecked(), false, "off by default");
	await box.click();
	await waitFor(
		async () => (await w.listed()).find((r) => r.name === "fox")?.cloud,
		"the hub has the switch on",
	);
	await page.reload();
	const again = await open("fox");
	await waitFor(() => again.isChecked(), "still on after the reload");
	const html = await page.content();
	assert.equal(await (await open("rules")).isChecked(), false);

	const others = (l: typeof was) => l.filter((r) => r.name !== "fox");
	assert.deepEqual(others(await w.listed()), others(was));
	await Promise.all(reads);
	assert.ok(
		seen.some((t) => t.includes('"cloud":true')),
		"the hub's responses were read",
	);
	for (const t of [html, ...seen]) assert.ok(!t.includes(TOKEN), "no token");
	assert.deepEqual(errors, []);
});
