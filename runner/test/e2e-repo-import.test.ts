/**
 * FOX-128 end to end, the upgrade: a hub.db from before (tickets naming
 * repos, no repo rows) plus a repos.json is opened the way `startHub` in
 * hub/src/main.ts does (stores, then the hub migrations, here with the
 * runner's home as the hub's home); migration `0003-repos-json` imports
 * the file as unsigned repos (D3: URL = the hub-side clone's fox-sync, else
 * empty). The Repos tab lists them as Unsigned and the old tickets still
 * match their repo (`fixtures/repo-world.ts`).
 */

import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import type { Repo } from "@fox/shared";
import { TicketStore } from "../../hub/src/tickets.ts";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	repoList,
	repoPage,
	repoReboot,
	repoRunner,
	repoSetup,
	repoTeardown,
	repoTicket,
	repoWorld,
} from "./fixtures/repo-world.ts";
import { openTicket, ticketDetail, ticketForm } from "./fixtures/tickets-ui.ts";

const OLD: Repo[] = [
	{ name: "demo-app", path: "work/demo-app" },
	{ name: "plain-app", path: "work/plain-app" },
];

before(async () => {
	await repoSetup("fox-e2e-repo-import-", { web: true });
});
afterEach(repoTeardown);
after(async () => {
	await closeBrowser();
});

describe("upgrading a hub.db with only a repos.json (FOX-128)", () => {
	test("an old hub.db and repos.json: every repo shows in the Repos tab as Unsigned (URL from the hub's clone where it has one), the old tickets still match their repo, still after a hub restart [FOX-128 AC4]", async () => {
		const ids: Record<string, number> = {};
		const w = await repoWorld({
			// The hub's home has a clone of demo-app only.
			clone: ["work/demo-app"],
			oldDb: async (db) => {
				const old = new TicketStore(db, undefined, OLD);
				for (const r of OLD)
					ids[r.name] = old.create(
						{
							title: `舊工單 ${r.name}`,
							repo: r.name,
							story: "身為擁有者，我想要升級後照舊。",
							acceptance: ["照做"],
						},
						"user",
					).id;
				old.close();
			},
			importJson: OLD,
		});
		const listed = await repoList(w);
		assert.deepEqual(
			listed
				.map((r) => ({
					name: r.name,
					path: r.path,
					url: r.url ?? "",
					signed: r.signed,
				}))
				.sort((a, b) => a.name.localeCompare(b.name)),
			[
				{ name: "demo-app", path: "work/demo-app", url: w.up, signed: false },
				{ name: "plain-app", path: "work/plain-app", url: "", signed: false },
			],
		);
		for (const r of OLD) assert.equal(repoTicket(w, ids[r.name]).repo, r.name);
		// The hub takes the imported names for tickets.
		const fresh = w.tickets.create(
			{
				title: "升級後新工單",
				repo: "plain-app",
				story: "身為擁有者，我想要新工單。",
				acceptance: ["照做"],
			},
			"user",
		);
		assert.equal(fresh.repo, "plain-app");

		await repoRunner(w);
		const page = await repoPage(w);
		await page
			.locator("nav.tabs")
			.getByRole("button", { name: "Repos", exact: true })
			.click();
		for (const r of OLD) {
			const row = page.locator(`[data-repo="${r.name}"]`);
			await row.waitFor();
			const text = (await row.textContent()) ?? "";
			assert.match(text, /Unsigned/);
			assert.ok(text.includes(r.path), `${r.name}'s path shown`);
		}
		assert.ok(
			(
				(await page.locator('[data-repo="demo-app"]').textContent()) ?? ""
			).includes(w.up),
		);
		// The old draft's editor has its repo picked, on the list.
		await openTicket(page, ids["plain-app"]);
		await ticketDetail(page).getByRole("button", { name: "Edit" }).click();
		const sel = ticketForm(page).getByLabel("Repo");
		assert.equal(await sel.inputValue(), "plain-app");
		assert.deepEqual(
			(
				await sel
					.locator("option")
					.evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value))
			).sort(),
			["demo-app", "plain-app"],
		);

		// Still there after a hub restart on the same hub.db.
		await repoReboot(w);
		assert.deepEqual((await repoList(w)).map((r) => r.name).sort(), [
			"demo-app",
			"plain-app",
		]);
	});
});
