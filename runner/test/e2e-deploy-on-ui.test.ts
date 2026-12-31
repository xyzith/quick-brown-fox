/**
 * FOX-347 in headless Chromium: "Deploy on" on a repo's settings page, one
 * of the runners or unspecified, saved with the page's Save
 * (fixtures/repo-runners.ts, fixtures/deploy-on.ts).
 */
import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import { DO_REPO, doScript, doWorld } from "./fixtures/deploy-on.ts";
import { rrPage, rrSetup, rrTeardown } from "./fixtures/repo-runners.ts";
import { waitFor } from "./fixtures/util.ts";

before(() => rrSetup("fox-e2e-deploy-on-ui-", { web: true }));
afterEach(rrTeardown);
after(closeBrowser);

test("Deploy on offers unspecified and both runners; Rho, then unspecified again, each stays after Save and a reload [FOX-347 AC1]", async () => {
	const { w } = await doWorld();
	const { page } = await rrPage(w);
	await page.goto(`/admin#/repos/${DO_REPO}`);
	const main = page.locator("fox-app main");
	// The page's own fields are there: a missing select is the feature's.
	await main.getByLabel("Deploy script", { exact: true }).waitFor();
	const select = main.getByRole("combobox", { name: "Deploy on", exact: true });
	await select.waitFor({ timeout: 10_000 });
	const shows = (value: string) =>
		waitFor(
			async () => (await select.inputValue()) === value,
			`Deploy on shows "${value}"`,
		);
	await shows("");
	const values = await select
		.locator("option")
		.evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));
	assert.deepEqual(values.toSorted(), ["", "nova", "rho"]);
	for (const value of ["rho", ""]) {
		const old = JSON.stringify(w.repos.get(DO_REPO)?.config);
		await select.selectOption(value);
		await main.getByRole("button", { name: "Save", exact: true }).click();
		await waitFor(
			() => JSON.stringify(w.repos.get(DO_REPO)?.config) !== old,
			"saved",
		);
		await page.reload();
		await select.waitFor();
		await shows(value);
		const body = w.repos.get(DO_REPO)?.config?.body as unknown as Record<
			string,
			unknown
		>;
		assert.deepEqual(
			body.deployOn,
			value ? { id: value, pub: w.live.rho?.pub } : undefined,
		);
		assert.equal(body.deploy, doScript(w), "the script stays");
	}
});
