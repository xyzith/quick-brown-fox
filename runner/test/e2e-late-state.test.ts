import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, test } from "node:test";
import type { RunnerId } from "@fox/shared";
import type { Page } from "playwright";
import { pair } from "../src/pair-cli.ts";
import { controlSocket } from "../src/paths.ts";
import { ownerHeaders } from "./fixtures/access.ts";
import { closeBrowser, openAdmin, pairInPage } from "./fixtures/browser.ts";
import {
	type FinishWorld,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { closePairing, holdHub, onFirstLook } from "./fixtures/late-state.ts";

let w: FinishWorld;
let admin: Awaited<ReturnType<typeof openAdmin>>;
let page: Page;
let link: Awaited<ReturnType<typeof holdHub>>;

before(() => finishSetup("fox-e2e-late-state-", { web: true }));
beforeEach(async () => {
	w = await finishWorld({ order: ["nova", "rho"] });
	admin = await openAdmin(w.http, ownerHeaders);
	page = admin.page;
	link = await holdHub(page);
});
afterEach(async () => {
	await admin.context.close();
	await finishTeardown();
});
after(closeBrowser);

/** The runner the page is paired with by pairInPage(`named`), while `other` would take it too. */
async function pairedWith(named: RunnerId, other: RunnerId) {
	let late = 0;
	onFirstLook(page, () => {
		late = link.release();
	});
	const code = async () =>
		(await page.locator("fox-pair .code").textContent()) ?? "";
	const taken = pair(controlSocket(w.paths[other]), {
		ask: code,
		say: () => {},
	});
	try {
		const winner = await Promise.race([
			pairInPage(page, controlSocket(w.paths[named]), "Late page", named).then(
				() => named,
			),
			taken.then((ok) => (ok ? other : `${other}'s window closed`)),
		]);
		assert.ok(late > 0, "runner states were held until the first look");
		return winner;
	} finally {
		await closePairing(controlSocket(w.paths[named]));
		await closePairing(controlSocket(w.paths[other]));
	}
}

test("the page hears of both runners only after pairInPage's first look: it pairs with the one named, not the first [FOX-392 AC4]", async () => {
	await finishRunner(w, "nova");
	await finishRunner(w, "rho");
	link.hold();
	await page.reload();
	assert.equal(await pairedWith("rho", "nova"), "rho");
});

test("the page knows one runner and hears of the named one only after pairInPage's first look: it pairs with the one named [FOX-392 AC4]", async () => {
	await finishRunner(w, "rho");
	await page.reload();
	await page
		.locator("fox-pair")
		.getByRole("button", { name: "Pair", exact: true, disabled: false })
		.waitFor();
	link.hold();
	await finishRunner(w, "nova");
	assert.equal(await pairedWith("nova", "rho"), "nova");
});
