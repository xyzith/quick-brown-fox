/**
 * FOX-262 AC10 in Chromium: the ticket list fades the rows of tickets that
 * wait for an offline runner (running or ready, ran there). World:
 * finish-world.ts, the page paired with NOVA.
 */

import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { generateSigningKey } from "@fox/shared";
import type { Page } from "playwright";
import { controlSocket } from "../src/paths.ts";
import { agentPage } from "./fixtures/agents.ts";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	finishDevice,
	finishHandIn,
	finishHolds,
	finishReady,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishWorld,
} from "./fixtures/finish-world.ts";
import {
	autoStart,
	blockOn,
	ranOnReady,
	runningOn,
	sessionIdle,
	stopRunner,
} from "./fixtures/reassign.ts";
import { reloadTickets, ticketHead, ticketRow } from "./fixtures/tickets-ui.ts";
import { waitFor } from "./fixtures/util.ts";

before(() => finishSetup("fox-e2e-offline-tickets-", { web: true }));
afterEach(finishTeardown);
after(closeBrowser);

/** Row `id`'s computed opacity. */
const opacity = (page: Page, id: number) =>
	ticketRow(page, id).evaluate((b) => Number(getComputedStyle(b).opacity));

test("NOVA goes offline while Rho is online: only the rows of NOVA's running and ready tickets fade, and still open; its review and blocked tickets and Rho's running one do not; all are normal once NOVA is back [FOX-262 AC10]", async () => {
	const w = await finishWorld();
	await finishRunner(w, "nova");
	const d = await finishDevice(w);
	const running = await finishReady(w, "runs on NOVA");
	await sessionIdle(w, "nova", await runningOn(w, running, "nova"));
	// Paused, NOVA takes none of the tickets below.
	await autoStart(w, d, "nova", false);
	// Rho's limit keeps the tickets made by hand below off it.
	w.relay.setLimits({ nova: 3, rho: 1 });
	await finishRunner(w, "rho");
	const onRho = await finishReady(w, "runs on Rho");
	await sessionIdle(w, "rho", await runningOn(w, onRho, "rho"));
	const key = await generateSigningKey();
	const { id: ready } = await ranOnReady(w, key, "nova", "waits for NOVA");
	const { id: review } = await finishHandIn(
		w,
		"nova",
		"handed in",
		"b.txt",
		"b\n",
	);
	const blocked = await finishReady(w, "blocked");
	w.tickets.start(blocked, `nova-old-${blocked}`, "nova");
	blockOn(w, blocked, `nova-old-${blocked}`);

	const statuses = () =>
		[running, ready, review, blocked, onRho].map(
			(id) => finishTicket(w, id).status,
		);
	const want = ["running", "ready", "review", "blocked", "running"];
	assert.deepEqual(statuses(), want);
	const fading = [running, ready];
	const steady = [review, blocked, onRho];
	const { page } = await agentPage(w.http, controlSocket(w.paths.nova), "nova");
	const allNormal = async () => {
		for (const id of [...fading, ...steady])
			if ((await opacity(page, id)) !== 1) return false;
		return true;
	};
	await reloadTickets(page);
	await ticketRow(page, onRho).waitFor();
	assert.ok(await allNormal(), "nothing faded while both are online");

	await stopRunner(w, "nova");
	for (const id of fading)
		await waitFor(
			async () => (await opacity(page, id)) < 1,
			`FOX-${id} (${finishTicket(w, id).status} on NOVA) is faded`,
			5_000,
		);
	await finishHolds(async () => {
		for (const id of steady) if ((await opacity(page, id)) !== 1) return false;
		return true;
	}, "the other rows are not faded");
	assert.deepEqual(statuses(), want);
	for (const id of fading) {
		await ticketRow(page, id).click({ timeout: 5_000 });
		await ticketHead(page, id).waitFor({ timeout: 5_000 });
	}

	await finishRunner(w, "nova");
	await waitFor(allNormal, "every row is normal once NOVA is back", 10_000);
	assert.deepEqual(statuses(), want);
});
