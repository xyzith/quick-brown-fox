/**
 * FOX-76 end to end, the runner half: one-time runner migrations. Each test
 * its own hub with a NOVA and a Rho runner (fixtures/finish-world.ts: own
 * homes and state dirs), each runner given its own migration list through
 * the `migrations` option; records are `<stateDir>/migrations.json`. The
 * failure test reads the 工單 tab's runner line in headless Chromium.
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import type { RunnerId } from "@fox/shared";
import type { RunnerMigration } from "../src/migrate.ts";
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
import { reloadTickets, runnerRows } from "./fixtures/tickets-ui.ts";
import { assertAt, waitFor } from "./fixtures/util.ts";

/** `<stateDir>/migrations.json`, or undefined when there is none. */
async function records(
	w: FinishWorld,
	role: RunnerId,
): Promise<{ id: string; at: string }[] | undefined> {
	const text = await readFile(
		join(w.paths[role].stateDir, "migrations.json"),
		"utf8",
	).catch(() => undefined);
	return text === undefined ? undefined : JSON.parse(text);
}

/** Stops that runner and waits until the hub sees it gone. */
async function down(w: FinishWorld, role: RunnerId) {
	await w.live[role]?.stop();
	delete w.live[role];
	await waitFor(() => !w.relay.runnerState(role).online, `${role} offline`);
}

before(async () => {
	await finishSetup("fox-e2e-runner-migrations-", { web: true });
});
afterEach(finishTeardown);
after(closeBrowser);

describe("runner one-time migrations (FOX-76)", () => {
	test("a migration the state dir has no record of runs once at start, before the runner is at the hub, and is recorded in migrations.json; started again it does not run [FOX-76 AC6]", async () => {
		const w = await finishWorld();
		const ran: { online: boolean }[] = [];
		const m: RunnerMigration = {
			id: "0001-move-settings",
			run: () => {
				ran.push({ online: w.relay.runnerState("nova").online });
			},
		};
		const from = Date.now();
		await finishRunner(w, "nova", { migrations: [m] });
		assert.equal(ran.length, 1, "ran once");
		assert.equal(ran[0].online, false, "before it connected to the hub");
		const rec = await records(w, "nova");
		assert.deepEqual(
			rec?.map((r) => r.id),
			["0001-move-settings"],
		);
		assertAt(rec?.[0]?.at ?? "", from);

		await down(w, "nova");
		await finishRunner(w, "nova", { migrations: [m] });
		assert.equal(ran.length, 1, "not run again on the next start");
		assert.deepEqual(await records(w, "nova"), rec, "record unchanged");
	});

	test("two migrations not run yet are recorded in list order [FOX-76 AC6]", async () => {
		const w = await finishWorld();
		const order: string[] = [];
		const mk = (id: string): RunnerMigration => ({
			id,
			run: async () => {
				order.push(id);
			},
		});
		await finishRunner(w, "nova", {
			migrations: [mk("0001-first"), mk("0002-second")],
		});
		assert.deepEqual(order, ["0001-first", "0002-second"]);
		assert.deepEqual(
			(await records(w, "nova"))?.map((r) => r.id),
			["0001-first", "0002-second"],
		);
	});

	test("NOVA and Rho, each with its own state dir: the same migration runs once on each and reads each one's home and paths [FOX-76 AC7]", async () => {
		const w = await finishWorld();
		const seen: { home: string; stateDir: string }[] = [];
		const m: RunnerMigration = {
			id: "0001-per-role",
			run: (ctx) => {
				seen.push({
					home: ctx.home,
					stateDir: ctx.paths.stateDir,
				});
				ctx.log(`migration saw home ${ctx.home}`);
			},
		};
		await finishRunner(w, "nova", { migrations: [m] });
		await finishRunner(w, "rho", { migrations: [m] });
		assert.deepEqual(
			seen.toSorted((a, b) => a.home.localeCompare(b.home)),
			[
				{ home: w.homes.nova, stateDir: w.paths.nova.stateDir },
				{ home: w.homes.rho, stateDir: w.paths.rho.stateDir },
			].toSorted((a, b) => a.home.localeCompare(b.home)),
		);
		for (const role of ["nova", "rho"] as const)
			assert.deepEqual(
				(await records(w, role))?.map((r) => r.id),
				["0001-per-role"],
				`${role} recorded it in its own state dir`,
			);

		// Both again: neither runs it a second time.
		await down(w, "nova");
		await down(w, "rho");
		await finishRunner(w, "nova", { migrations: [m] });
		await finishRunner(w, "rho", { migrations: [m] });
		assert.equal(seen.length, 2, "once on each runner, not again");
	});

	test("a migration that throws: no record, the log has its id and error, the runner is at the hub with auto-start paused and the 工單 tab's line says migration <id> 失敗; fixed and started again it runs and is recorded, and auto-start is back [FOX-76 AC8]", async () => {
		const w = await finishWorld();
		const id = "0001-broken-config";
		let tries = 0;
		const broken: RunnerMigration = {
			id,
			run: () => {
				tries++;
				throw new Error("config.json is not JSON");
			},
		};
		const r = await finishRunner(w, "nova", { migrations: [broken] });
		assert.equal(tries, 1);
		assert.equal(r.hubConnected, true, "the runner is at the hub");
		const recs = await records(w, "nova");
		assert.ok(
			!(recs ?? []).some((x) => x.id === id),
			"no record of the failed migration",
		);
		assert.ok(
			w.logs.nova.some(
				(l) => l.includes(id) && l.includes("config.json is not JSON"),
			),
			`a log line with the id and the error:\n${w.logs.nova.join("\n")}`,
		);
		await waitFor(
			() => w.relay.runnerState("nova").autoStart === false,
			"the hub sees NOVA's auto-start paused",
		);
		// Paused for this start only (decision D2): settings.json keeps the
		// owner's own setting.
		const settings = await readFile(
			join(w.paths.nova.stateDir, "settings.json"),
			"utf8",
		).catch(() => "{}");
		assert.notEqual(
			(JSON.parse(settings) as { autoStart?: boolean }).autoStart,
			false,
			"the failure is not written into settings.json",
		);

		const { page } = await openAdmin(w.http, ownerHeaders);
		await pairInPage(page, controlSocket(w.paths.nova), "Playwright");
		await page.locator("nav.tabs").waitFor({ state: "visible" });
		await reloadTickets(page);
		const novaLine = async () =>
			(await runnerRows(page)).find((x) => !x.rho)?.text ?? "";
		await waitFor(
			async () => (await novaLine()).includes(`migration ${id} failed`),
			"NOVA's line says the migration failed",
		).catch(async (e: Error) => {
			throw new Error(`${e.message}; the line: ${await novaLine()}`);
		});

		// Fixed (same id, no throw) and started again: it runs and is recorded.
		await down(w, "nova");
		let fixedRuns = 0;
		const fixed: RunnerMigration = {
			id,
			run: () => {
				fixedRuns++;
			},
		};
		await finishRunner(w, "nova", { migrations: [fixed] });
		assert.equal(fixedRuns, 1, "the fixed migration ran");
		assert.deepEqual(
			(await records(w, "nova"))?.map((x) => x.id),
			[id],
		);
		await waitFor(
			() => w.relay.runnerState("nova").autoStart === true,
			"auto-start back to the owner's setting (on)",
		);
		await waitFor(
			async () => !(await novaLine()).includes(`migration ${id} failed`),
			"the failure is gone from NOVA's line",
		);
	});
});
