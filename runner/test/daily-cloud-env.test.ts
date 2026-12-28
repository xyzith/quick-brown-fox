import assert from "node:assert/strict";
import { test } from "node:test";
import { serveOptions } from "../src/serve-options.ts";

const TOKEN = "made-up-token-123456";
const dailyCloud = (env: Record<string, string>) =>
	serveOptions({
		env: {
			HUB_URL: "https://hub.example.com",
			CF_ACCESS_CLIENT_ID: "id",
			CF_ACCESS_CLIENT_SECRET: "secret",
			...env,
		},
		home: "/srv/home",
	}).dailyCloud;
const full = {
	DAILY_CLOUD_REPO: "fox",
	DAILY_CLOUD_URL: "https://api.example.com/fire",
	DAILY_CLOUD_TOKEN: TOKEN,
};

test("the env file's cloud task: all three or none (FOX-278)", () => {
	assert.equal(dailyCloud({}), undefined);
	assert.deepEqual(dailyCloud(full), {
		repo: "fox",
		url: "https://api.example.com/fire",
		token: TOKEN,
	});
	assert.throws(
		() => dailyCloud({ ...full, DAILY_CLOUD_URL: "" }),
		/set all of DAILY_CLOUD_REPO/,
	);
});

test("a bad value is refused without quoting it (FOX-278)", () => {
	for (const bad of [
		{ DAILY_CLOUD_URL: "http://api.example.com/fire" },
		{ DAILY_CLOUD_URL: TOKEN },
		{ DAILY_CLOUD_TOKEN: `${TOKEN} x` },
	])
		assert.throws(
			() => dailyCloud({ ...full, ...bad }),
			(e: Error) =>
				/DAILY_CLOUD_(URL|TOKEN)/.test(e.message) && !e.message.includes(TOKEN),
		);
});
