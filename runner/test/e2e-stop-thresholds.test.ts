/**
 * FOX-197 end to end: the owner sets, on an agent's card, at which 5-hour and
 * 7-day use its Claude account stops starting tickets. The real page in
 * Chromium, the real hub scheduler, real runners with fake claude. World:
 * fixtures/agent-gates.ts. The card's names are in `fieldOf`, `saveOf`,
 * `alertsOn` below (one place to adjust them).
 */

import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { type RunnerId, resetText } from "@fox/shared";
import type { Locator, Page } from "playwright";
import type { DeviceClient } from "../src/devtools/device.ts";
import { controlSocket } from "../src/paths.ts";
import {
	gateAccount,
	gateChat,
	gateOrder,
	gateRunner,
	gateRunsOn,
} from "./fixtures/agent-gates.ts";
import {
	agentDetails,
	agentPage,
	agentShows,
	agentViews,
	detailsClose,
} from "./fixtures/agents.ts";
import { type AdminPage, closeBrowser } from "./fixtures/browser.ts";
import { claudePid, processAlive } from "./fixtures/cancel-cleanup.ts";
import {
	type FinishWorld,
	finishHolds,
	finishReady,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { sessionIdle, sessionOut, stopRunner } from "./fixtures/reassign.ts";
import { openTicket, ticketDetail } from "./fixtures/tickets-ui.ts";
import { waitFor } from "./fixtures/util.ts";

const X = gateAccount("1");
const Y = gateAccount("2");

type Field = "five" | "seven";
/** What the two boxes hold. */
type Shown = Record<Field, string>;
const LABEL: Shown = {
	five: "Stop at 5-hour usage (%)",
	seven: "Stop at 7-day usage (%)",
};

/** A threshold's box in an agent's section. */
const fieldOf = (section: Locator, f: Field) =>
	section.getByLabel(LABEL[f], { exact: true });
/** The section's button that saves both thresholds. */
const saveOf = (section: Locator) =>
	section.getByRole("button", { name: "Save thresholds", exact: true });
/** Every error the page shows now (the toast's text is a role=alert). */
const alertsOn = (page: Page) =>
	page.locator('[role="alert"]:visible').filter({ hasText: /\S/ });

let pages: AdminPage[] = [];

/** A page paired with NOVA. */
async function novaPage(w: FinishWorld) {
	const a = await agentPage(w.http, controlSocket(w.paths.nova), "nova");
	pages.push(a);
	return a.page;
}

/** Fails, saying so, while the section has no threshold boxes. */
async function hasFields(section: Locator) {
	for (const f of ["five", "seven"] as const)
		await fieldOf(section, f)
			.waitFor({ timeout: 5000 })
			.catch(() => assert.fail(`the agent's card has "${LABEL[f]}"`));
}

/** The section shows `want` (within 5s: another card's save reaches it). */
async function shows(section: Locator, want: Shown, what: string) {
	await hasFields(section);
	const now = async (): Promise<Shown> => ({
		five: await fieldOf(section, "five").inputValue(),
		seven: await fieldOf(section, "seven").inputValue(),
	});
	await waitFor(
		async () => JSON.stringify(await now()) === JSON.stringify(want),
		what,
		5000,
	).catch(async () => assert.deepEqual(await now(), want, what));
}

/** Types `v` and presses Save; resolves when the save is over. */
async function save(section: Locator, v: Partial<Shown>) {
	await hasFields(section);
	for (const f of ["five", "seven"] as const) {
		const x = v[f];
		if (x !== undefined) await fieldOf(section, f).fill(x);
	}
	const b = saveOf(section);
	await b.click({ timeout: 5000 });
	await waitFor(
		async () =>
			(await b.isEnabled()) && (await b.getAttribute("aria-busy")) !== "true",
		"the save is over",
		5000,
	);
}

/** The owner sets thresholds that are fine: no error shows. */
async function setThresholds(
	page: Page,
	runner: RunnerId,
	agent: string,
	v: Partial<Shown>,
) {
	const s = await agentDetails(page, runner, agent);
	await save(s, v);
	assert.deepEqual(await alertsOn(page).allTextContents(), [], "no error");
	return s;
}

/** claude reports `five` / `seven` use on `agent`; the hub has it. Resets in an hour and in two days. */
async function report(
	d: DeviceClient,
	agent: string,
	five: number,
	seven: number,
) {
	await gateChat(d, "nova", agent, `RATE ${five} ${seven} 3600 172800`);
	return waitFor(() => {
		const w = agentViews(d, "nova")?.find((a) => a.id === agent) as
			| { quota?: { windows?: Record<string, Window> } }
			| undefined;
		const { five_hour: h, seven_day: s } = w?.quota?.windows ?? {};
		return (
			h?.utilization === five &&
			s?.utilization === seven && { h, s: s as Window }
		);
	}, `the hub has ${agent}'s ${five} / ${seven}`);
}
interface Window {
	utilization: number;
	resetsAt: number;
}

const staysReady = (w: FinishWorld, id: number) =>
	finishHolds(
		() => finishTicket(w, id).status === "ready",
		`ticket ${id} waits`,
		1500,
	);

/** The ticket's detail says the quota holds it, until `resetsAt`. */
async function saysPaused(page: Page, id: number, resetsAt: number) {
	await detailsClose(page);
	await openTicket(page, id);
	await agentShows(
		ticketDetail(page).locator(".start-block"),
		// The account it names after it is not this ticket's.
		new RegExp(`^Quota paused, resets at ${resetText(resetsAt)}( \\(|$)`),
		"the detail says the quota is paused and when it resets",
		10_000,
	);
}

before(() => finishSetup("fox-e2e-stop-thresholds-", { web: true }));
afterEach(async () => {
	for (const a of pages) await a.context.close().catch(() => {});
	pages = [];
	await finishTeardown();
});
after(() => closeBrowser());

describe("an account's stop thresholds in Details (FOX-197)", () => {
	test("agents of one account, on one runner and on another, all show what the owner saves on one of their cards, also after a reload; another account keeps its own [FOX-197 AC1]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { agents: n } = await gateRunner(w, "nova", [X, X]);
		const { agents: p } = await gateRunner(w, "rho", [X, Y]);
		const page = await novaPage(w);
		for (const a of p) await agentDetails(page, "rho", a.id);
		const first = await agentDetails(page, "nova", n[0].id);
		await shows(first, { five: "80", seven: "90" }, "the defaults at first");
		const want = { five: "95", seven: "97" };
		const second = await setThresholds(page, "nova", n[1].id, want);
		await shows(second, want, "the card it was saved on");
		await shows(first, want, "the other card, without a reload");
		const everywhere = async (when: string) => {
			for (const [runner, agent] of [
				["nova", n[0].id],
				["nova", n[1].id],
				["rho", p[0].id],
			])
				await shows(
					await agentDetails(page, runner, agent),
					want,
					`${runner}/${agent} ${when}`,
				);
			await shows(
				await agentDetails(page, "rho", p[1].id),
				{ five: "80", seven: "90" },
				`the other account ${when}`,
			);
		};
		await everywhere("after the save");
		await page.reload();
		await everywhere("after a reload");
	});

	test("at 72% with the 5-hour threshold at 70% an approved ticket waits on the quota; the owner sets 95% and it starts by itself, the runner not restarted [FOX-197 AC2]", async () => {
		// The periodic look as in production: the save itself must start it.
		const w = await finishWorld({
			order: ["nova", "rho"],
			hub: { scheduleMs: 30_000 },
		});
		let restarts = 0;
		const { d, agents: n } = await gateRunner(w, "nova", [X], {
			onRestart: () => restarts++,
		});
		const { h } = await report(d, n[0].id, 0.72, 0.1);
		const runner = w.live.nova;
		const connects = () =>
			w.logs.nova.filter((l) => l.startsWith("hub: connected")).length;
		assert.equal(connects(), 1, "NOVA connected once so far");
		const page = await novaPage(w);
		await setThresholds(page, "nova", n[0].id, { five: "70" });
		const id = await finishReady(w, "一");
		// finishReady goes past the hub's API, so tell the scheduler as that does.
		w.relay.onTicketChanged?.(id);
		await saysPaused(page, id, h.resetsAt);
		await staysReady(w, id);
		await setThresholds(page, "nova", n[0].id, { five: "95" });
		await waitFor(
			() => finishTicket(w, id).status === "running",
			"the ticket starts by itself",
			10_000,
		);
		await gateRunsOn(w, id, "nova", n[0]);
		assert.equal(w.live.nova, runner, "the same runner");
		assert.equal(connects(), 1, "NOVA never connected again");
		assert.equal(restarts, 0, "no restart");
	});

	test("at 85% of 7 days a ticket starts under the 90% threshold; the owner sets 80% and the next approved one waits, its detail naming the quota and the 7-day reset, the running one goes on [FOX-197 AC3]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		w.relay.setLimits({ nova: 2 });
		const { d, agents: n } = await gateRunner(w, "nova", [X]);
		const { h, s } = await report(d, n[0].id, 0, 0.85);
		assert.notEqual(resetText(h.resetsAt), resetText(s.resetsAt));
		const running = await finishReady(w, "一");
		await gateRunsOn(w, running, "nova", n[0]);
		const page = await novaPage(w);
		await shows(
			await agentDetails(page, "nova", n[0].id),
			{ five: "80", seven: "90" },
			"the 7-day threshold is 90% before",
		);
		await setThresholds(page, "nova", n[0].id, { seven: "80" });
		const id = await finishReady(w, "二");
		await saysPaused(page, id, s.resetsAt);
		await staysReady(w, id);
		assert.equal(finishTicket(w, running).status, "running", "goes on");
	});

	test("both accounts at 70%: B, first in the order, shows the default 80% and 90%, and the ticket goes to A, set to 95% [FOX-197 AC4]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { d, agents } = await gateRunner(w, "nova", [Y, X]);
		const [b, a] = agents;
		assert.deepEqual(
			await gateOrder(w.http),
			[`nova/${b.id}`, `nova/${a.id}`],
			"B before A",
		);
		await report(d, b.id, 0.7, 0.1);
		await report(d, a.id, 0.7, 0.1);
		const page = await novaPage(w);
		await setThresholds(page, "nova", a.id, { five: "95" });
		await shows(
			await agentDetails(page, "nova", b.id),
			{ five: "80", seven: "90" },
			"B's defaults",
		);
		await gateRunsOn(w, await finishReady(w, "一"), "nova", a);
	});

	test("a ticket session a restart cut off waits while use is over the threshold; the owner raises it and the session goes on at once, not at the reset [FOX-197 AC2]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { d, agents: n } = await gateRunner(w, "nova", [X]);
		const id = await finishReady(w, "一", { prompt: "SLEEP 3600000" });
		const sid = await gateRunsOn(w, id, "nova", n[0]);
		await waitFor(
			async () => (await sessionOut(w, "nova", sid)).includes("SLEEP 3600000"),
			"its first turn began",
		);
		// Killed first: a runner that stops waits for its claudes' turns.
		const pid = await claudePid(w, "nova", sid);
		process.kill(pid, "SIGKILL");
		await waitFor(() => !processAlive(pid), "its claude is gone");
		await report(d, n[0].id, 0.85, 0.1);
		await stopRunner(w, "nova");

		await gateRunner(w, "nova", [X]);
		const held = () => w.live.nova?.quota.resumes.map((r) => r.sessionId);
		await waitFor(() => held()?.includes(sid), "it waits for the quota");
		await finishHolds(() => held()?.includes(sid) === true, "still", 1500);
		await setThresholds(await novaPage(w), "nova", n[0].id, { five: "95" });
		await sessionIdle(w, "nova", sid);
		assert.deepEqual(held(), [], "nothing waits any more");
	});

	for (const f of ["five", "seven"] as const)
		test(`"${LABEL[f]}" of 0, 101 or 80.5: an error shows, nothing is saved, the values stay, also after a reload [FOX-197 AC5]`, async () => {
			const w = await finishWorld({ order: ["nova", "rho"] });
			// The second agent's card shows what the account has, with no draft in it.
			const { agents: n } = await gateRunner(w, "nova", [X, X]);
			const page = await novaPage(w);
			const kept = { five: "60", seven: "65" };
			await setThresholds(page, "nova", n[0].id, kept);
			for (const bad of ["0", "101", "80.5"]) {
				await page.reload();
				const s = await agentDetails(page, "nova", n[0].id);
				await shows(s, kept, `the values before ${bad}`);
				assert.equal(await alertsOn(page).count(), 0, "no error before");
				await save(s, { [f]: bad });
				await waitFor(
					async () => (await alertsOn(page).count()) > 0,
					`an error for ${bad}`,
					5000,
				);
				await shows(
					await agentDetails(page, "nova", n[1].id),
					kept,
					`the account's other card after ${bad}`,
				);
				await page.reload();
				for (const { id } of n)
					await shows(
						await agentDetails(page, "nova", id),
						kept,
						`${id} after ${bad} and a reload`,
					);
			}
		});
});
