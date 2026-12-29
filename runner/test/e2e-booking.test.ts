/**
 * FOX-196 end to end, what the owner and a planner see and set: a ticket's
 * booking, and an account's 5-hour total measured over two runners. The real
 * page in Chromium, a real hub, real runners with fake claude. What the
 * bookings do to starts: e2e-booking-start.test.ts. Names: fixtures/booking.ts.
 */

import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import type { RunnerId } from "@fox/shared";
import type { DeviceClient } from "../src/devtools/device.ts";
import { gateAccount, gateChat, gateRunner } from "./fixtures/agent-gates.ts";
import { agentDetails, agentShows } from "./fixtures/agents.ts";
import {
	bookingFlags,
	bookingMeasure,
	bookingPage,
	bookingPagesClose,
	bookingPast,
	bookingShown,
	bookingTurn,
	bookingType,
	totalShown,
} from "./fixtures/booking.ts";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	type FinishWorld,
	finishReady,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishWorld,
} from "./fixtures/finish-world.ts";
import {
	autoStart,
	runningOn,
	sessionIdle,
	sessionInitLine,
} from "./fixtures/reassign.ts";
import { openTicket, ticketDetail } from "./fixtures/tickets-ui.ts";
import { runnerCli, sleep } from "./fixtures/util.ts";

const X = gateAccount("1");
const SIX = ["One", "Two", "Three", "Four", "Five", "Six"];
const MEDIAN = 2.37;
/** Seven costs around MEDIAN (only the last 10 count); their mean is far from it. */
const LIGHT = [0.9, 1.3, 2.1, MEDIAN, 2.9, 9, 14];

/** Done light tickets with 5 to 7 criteria (LIGHT), and other classes. */
function history(w: FinishWorld) {
	for (const [i, usd] of LIGHT.entries())
		bookingPast(w, "light", 5 + (i % 3), usd);
	for (let i = 0; i < 11; i++) {
		bookingPast(w, "light", 2, 0.1 + i / 100);
		bookingPast(w, "light", 9, 31 + i);
		bookingPast(w, "heavy", 6, 51 + i);
	}
}

const inHours = (h: number) => Math.floor(Date.now() / 1000) + h * 3600;

/** A chat on `agent`, one free turn done. */
async function chatOn(
	w: FinishWorld,
	d: DeviceClient,
	runner: RunnerId,
	agent: string,
) {
	const sid = await gateChat(d, runner, agent, "COST 0");
	await sessionIdle(w, runner, sid);
	return sid;
}

before(() => finishSetup("fox-e2e-booking-", { web: true }));
afterEach(async () => {
	await bookingPagesClose();
	await finishTeardown();
});
after(() => closeBrowser());

describe("a ticket's booking (FOX-196)", () => {
	test("a planner sees the baseline and how many tickets it rests on when it creates a draft; its draft update sets another booking with a reason, both on the ticket page [FOX-196 AC2]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { d } = await gateRunner(w, "nova", [X]);
		history(w);
		const a = await d.command(
			"session.create",
			{ cwd: w.clones.nova, prompt: "Plan it", planner: true },
			undefined,
			"nova",
		);
		assert.equal(a.ok, true, a.error ?? "");
		const { sessionId } = a.result as { sessionId: string };
		const env = (await sessionInitLine(w, "nova", sessionId)).foxEnv;
		const made = await runnerCli(
			env,
			["ticket", "draft", "create", "-"],
			JSON.stringify({
				title: "Planned",
				repo: "fox",
				story: "Planned.",
				acceptance: SIX,
				weight: "light",
			}),
		);
		assert.equal(made.code, 0, made.stderr);
		const { id, ...rest } = JSON.parse(made.stdout) as { id: number };
		const out = JSON.stringify(rest) + made.stderr;
		assert.match(out, /\b2\.37\b/, "the baseline");
		assert.match(out, /"tickets":\s*7\b/, "how many tickets it rests on");

		const reason = "Touches every page, more than its criteria say";
		const updated = await runnerCli(env, [
			"ticket",
			"draft",
			"update",
			String(id),
			...bookingFlags(4.2, reason),
		]);
		assert.equal(updated.code, 0, updated.stderr);
		const page = await bookingPage(w);
		await openTicket(page, id);
		await bookingShown(page, 4.2);
		await agentShows(ticketDetail(page), new RegExp(reason), "the reason");
	});

	test("the owner changes the booking of an approved ticket on its page: stored, still approved with the same signature, and it starts on it [FOX-196 AC3]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { d } = await gateRunner(w, "nova", [X]);
		await autoStart(w, d, "nova", false);
		const id = await finishReady(w, "Approved");
		const { authorization, approvedAt } = finishTicket(w, id);
		assert.ok(authorization);
		const page = await bookingPage(w);
		await openTicket(page, id);
		await bookingType(page, 7.5);
		await bookingShown(page, 7.5);
		await page.reload();
		await openTicket(page, id);
		await bookingShown(page, 7.5);
		const t = finishTicket(w, id);
		assert.equal(t.status, "ready");
		assert.deepEqual(t.authorization, authorization, "the same signature");
		assert.equal(t.approvedAt, approvedAt);
		await autoStart(w, d, "nova", true);
		await runningOn(w, id, "nova");
	});
});

describe("an account's 5-hour total (FOX-196)", () => {
	test("two runners on one account each spend $1 per 5%: the total counts both, about $40 [FOX-196 AC4]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { d, agents: n } = await gateRunner(w, "nova", [X]);
		const { agents: p } = await gateRunner(w, "rho", [X]);
		const nova = await chatOn(w, d, "nova", n[0].id);
		const rho = await chatOn(w, d, "rho", p[0].id);
		const end = inHours(1);
		for (let i = 0; i < 6; i++) {
			const usd = i < 5 ? 1 : 0;
			await bookingTurn(w, d, "nova", nova, bookingMeasure(i * 0.05, end, usd));
			await bookingTurn(w, d, "rho", rho, `COST ${usd}`);
			// The Rho's cost reaches the hub before NOVA's next use.
			await sleep(100);
		}
		const page = await bookingPage(w);
		for (const [runner, agent] of [
			["nova", n[0].id],
			["rho", p[0].id],
		])
			await totalShown(
				await agentDetails(page, runner, agent),
				40,
				"automatic",
				0.15,
			);
	});
});
