/**
 * FOX-217: the Draw switch of an agent in the Runners tab.
 * Model: e2e-art-agents.test.ts (the Art checkbox).
 */
import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import {
	type Ability,
	matrixBox,
	matrixOpen,
} from "./fixtures/ability-matrix.ts";
import { agentsListed } from "./fixtures/agents.ts";
import { type AdminPage, closeBrowser } from "./fixtures/browser.ts";
import { finishSetup, finishTeardown } from "./fixtures/finish-world.ts";
import { grokStart } from "./fixtures/grok.ts";
import { waitFor } from "./fixtures/util.ts";

let admin: AdminPage | undefined;

before(() => finishSetup("fox-e2e-draw-page-", { web: true }));
afterEach(async () => {
	await admin?.context.close().catch(() => {});
	admin = undefined;
	await finishTeardown();
});
after(() => closeBrowser());

test("a new Grok agent has Draw off; switching it is saved and shows the same after a reload, on and off; the claude agent has no Draw [FOX-217 AC6]", async () => {
	const start = await grokStart();
	admin = start.admin;
	const { w, agent } = start;
	const { page } = admin;
	const box = async (of: string, name: Ability) => {
		await matrixOpen(page);
		return matrixBox(page, `nova/${of}`, name);
	};
	const saved = async () =>
		(await agentsListed(w.http))?.nova.find((x) => x.id === agent)?.caps.draw;
	const draw = await box(agent, "Draw");
	await draw
		.waitFor({ timeout: 5000 })
		.catch(() => assert.fail("the Grok agent has a Draw switch"));
	assert.equal(await draw.isChecked(), false, "off at first");
	assert.equal(await saved(), false, "off at first on the hub");
	await (await box("claude", "Art")).waitFor({ timeout: 5000 });
	assert.equal(await (await box("claude", "Draw")).count(), 0);
	for (const on of [true, false]) {
		await (await box(agent, "Draw")).click();
		await waitFor(async () => (await saved()) === on, `Draw saved as ${on}`);
		await page.reload();
		await waitFor(
			async () => (await (await box(agent, "Draw")).isChecked()) === on,
			`Draw shows ${on} after the reload`,
		);
	}
});
