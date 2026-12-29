/**
 * FOX-137 end to end: /admin as an installable web app. The manifest is found
 * the way a browser finds it (the page's <link rel="manifest">); it and its
 * icons are behind the Access login like the rest of /admin.
 */
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { after, before, test } from "node:test";
import { ownerHeaders } from "./fixtures/access.ts";
import {
	buildWeb,
	closeBrowser,
	openAdmin,
	webDirs,
} from "./fixtures/browser.ts";
import { startHub, type TestHub } from "./fixtures/hub.ts";

let hub: TestHub;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;

before(async () => {
	web = await webDirs();
	await buildWeb(web);
	hub = await startHub({ web, log: () => {} });
});

after(async () => {
	await closeBrowser();
	hub?.made.close();
	hub?.server.close();
	if (web) await rm(web.distDir, { recursive: true, force: true });
});

/** The absolute URL of the /admin page's manifest link. */
async function manifestUrl() {
	const { context, page } = await openAdmin(hub.http, ownerHeaders);
	try {
		return await page
			.locator('link[rel="manifest"]')
			.evaluate((l) => (l as HTMLLinkElement).href);
	} finally {
		await context.close();
	}
}

test("without the Access JWT the manifest and the icons answer 401 like the rest of /admin [FOX-137 AC4]", async () => {
	const url = await manifestUrl();
	const read = await fetch(url, { headers: await ownerHeaders() });
	assert.equal(read.status, 200, url);
	const m = (await read.json()) as { icons: { src: string }[] };
	const bare = async (u: string | URL) => {
		const res = await fetch(u);
		return { status: res.status, body: await res.text() };
	};
	const other = await bare(`${hub.http}/admin/api/session`);
	assert.equal(other.status, 401);
	assert.ok(m.icons.length > 0, "the manifest lists icons");
	for (const u of [url, ...m.icons.map((i) => new URL(i.src, url))])
		assert.deepEqual(await bare(u), other, String(u));
});
