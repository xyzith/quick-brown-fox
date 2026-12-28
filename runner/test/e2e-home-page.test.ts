/** The home page `/` (FOX-277): only the title, nothing about the owner or the admin page. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { jwt, OWNER } from "./fixtures/access.ts";
import { startHub } from "./fixtures/hub.ts";

test("/ is a plain title: no email, no links, no /admin [FOX-277 AC1]", async (t) => {
	const hub = await startHub({});
	t.after(() => {
		hub.made.close();
		hub.server.close();
	});

	const res = await fetch(`${hub.http}/`, {
		headers: {
			"Cf-Access-Jwt-Assertion": await jwt({ email: OWNER }, "aud-hub"),
		},
	});
	assert.equal(res.status, 200);
	const page = await res.text();
	assert.match(page, /<h1\b[^>]*>\s*Quick Brown Fox\s*<\/h1>/);
	assert.ok(
		!page.toLowerCase().includes(OWNER.toLowerCase()),
		"the page shows the owner's email",
	);
	assert.doesNotMatch(page, /<a\b/i, "the page has a link");
	assert.ok(!page.includes("/admin"), "the page mentions /admin");
});
