/**
 * FOX-275 end to end in headless Chromium: the header's 「Trust new key」
 * button outlives a redraw, on a desktop and on a phone. One
 * fixtures/finish-world.ts world for the file, the page paired with NOVA;
 * each test gives the Rho a new key behind the page's back, then renames NOVA
 * so that a new status redraws the header.
 */
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { controlSocket } from "../src/paths.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { ownerHeaders } from "./fixtures/access.ts";
import {
	closeBrowser,
	launchBrowser,
	openAdmin,
	pairInPage,
} from "./fixtures/browser.ts";
import { assertBusy, clickAndLook, lookHelpers } from "./fixtures/busy.ts";
import {
	type FinishWorld,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { stopRunner } from "./fixtures/reassign.ts";

let w: FinishWorld;
let admin: Awaited<ReturnType<typeof openAdmin>> | undefined;

before(async () => {
	await finishSetup("fox-e2e-trust-key-", { web: true });
	w = await finishWorld();
	await finishRunner(w, "nova");
	await finishRunner(w, "rho");
	// Without Chromium each test fails on its own (launchBrowser says why).
	if (!(await launchBrowser().catch(() => undefined))) return;
	admin = await openAdmin(w.http, ownerHeaders);
	admin.page.setDefaultTimeout(20_000);
	await pairInPage(admin.page, controlSocket(w.paths.nova));
	await lookHelpers(admin.page);
	// The page has seen, and so remembers, the Rho's first key.
	await admin.page
		.locator('fox-runner-status [data-runner="rho"].good')
		.waitFor({ state: "attached" });
});

after(async () => {
	await admin?.context.close();
	await closeBrowser();
	await finishTeardown();
});

/** The Rho comes back with a new key, approved where the page cannot see it. */
async function changeRhoKey() {
	const { configDir } = w.paths.rho;
	const old = await loadOrCreateRunnerKey(configDir);
	await stopRunner(w, "rho");
	w.runners.remove(old.pub);
	await rm(join(configDir, "runner-key.json"));
	const fresh = await loadOrCreateRunnerKey(configDir);
	w.runners.add(fresh.pub, "Rho", "rho");
	await finishRunner(w, "rho");
}

for (const { what, size, phone } of [
	{ what: "1400px", size: { width: 1400, height: 900 }, phone: false },
	{ what: "390px", size: { width: 390, height: 800 }, phone: true },
])
	test(`${what}: a new status redraws the header while focus is on 「Trust new key」: it is the same button, still focused; confirmed, it is busy at once, then the warning and the button are gone [FOX-275 AC6]`, async () => {
		await launchBrowser();
		assert.ok(admin, "the page paired in before()");
		const { page } = admin;
		await admin.refreshHeaders();
		await page.setViewportSize(size);
		const header = page.locator("fox-runner-status");
		// The phone layout, and only it, has the toggle.
		await header
			.locator(".runners-toggle")
			.waitFor({ state: phone ? "visible" : "detached" });

		await changeRhoKey();
		const trust = header.getByRole("button", { name: "Trust new key" });
		const warning = header.getByText(
			"The key of Rho differs from the one remembered",
		);
		await trust.waitFor();
		assert.equal(await warning.count(), 1);
		// Focus and take hold of the button in one step.
		const button = await trust.evaluateHandle((b) => {
			(b as HTMLElement).focus();
			return b;
		});

		// The header shows the new name only once it is redrawn.
		const name = `NOVA ${what}`;
		w.relay.rename("nova", name);
		await header
			.locator('[data-runner="nova"]')
			.filter({ hasText: `${name} online` })
			.waitFor({ state: "attached" });

		const now = await trust.evaluate(
			(b, held) => ({
				same: b === held,
				focused: document.activeElement === held,
				active: document.activeElement?.localName,
			}),
			button,
		);
		assert.ok(
			now.same && now.focused,
			`after the redraw 「Trust new key」 is ${now.same ? "the same" : "another"} button, focus is ${now.focused ? "still on it" : `lost to <${now.active}>`}`,
		);

		const asked: string[] = [];
		page.once("dialog", (d) => asked.push(d.message()));
		assertBusy(await clickAndLook(trust), "Trust new key");
		assert.match(asked.join(), /^Did Rho really change its key\?/);
		await trust.waitFor({ state: "detached" });
		assert.equal(await warning.count(), 0, "the warning is gone");
	});
