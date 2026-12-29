/**
 * FOX-196's tests: a ticket's booking (USD) and an account's 5-hour total, on
 * the world of agent-gates.ts. Every name the feature adds (routes, labels,
 * texts, flags) is here: one place to adjust them.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import {
	type Priority,
	type RunnerId,
	signAuthorization,
	type Weight,
} from "@fox/shared";
import type { Locator, Page } from "playwright";
import type { DeviceClient } from "../../src/devtools/device.ts";
import { controlSocket } from "../../src/paths.ts";
import { gateChat } from "./agent-gates.ts";
import { agentApi, agentPage, agentShows, agentViews } from "./agents.ts";
import type { AdminPage } from "./browser.ts";
import { type FinishWorld, finishTicket } from "./finish-world.ts";
import { sessionIdle, sessionOut } from "./reassign.ts";
import { ticketDetail } from "./tickets-ui.ts";
import { eventually } from "./usage.ts";
import { tamperTicket, waitFor } from "./util.ts";

const SAVE_BOOKING = /^save booking$/i;
const BOOKING_LABEL = /^booking/i;
const SAVE_TOTAL = /^save (5-hour )?total$/i;
const TOTAL_LABEL = /^5-hour total/i;

/** `ticket draft update`'s flags for a booking and its reason. */
export const bookingFlags = (usd: number, reason: string) => [
	"--booking",
	String(usd),
	"--booking-reason",
	reason,
];

const money = (usd: number) => usd.toFixed(2).replace(".", "\\.");

let pages: AdminPage[] = [];
/** A page paired with NOVA; bookingPagesClose closes it. */
export async function bookingPage(w: FinishWorld) {
	const a = await agentPage(w.http, controlSocket(w.paths.nova), "nova");
	pages.push(a);
	return a.page;
}
export async function bookingPagesClose() {
	for (const a of pages) await a.context.close().catch(() => {});
	pages = [];
}

/** The open ticket's page says "Booking … $<usd>", followed by `after`. */
export const bookingShown = (page: Page, usd: number, after = "") =>
	agentShows(
		ticketDetail(page),
		new RegExp(`Booking[^$]{0,40}\\$${money(usd)}\\b${after}`, "i"),
		`the ticket page shows a booking of $${usd.toFixed(2)}`,
		10_000,
	);
/** What follows the amount of a booking nobody edited. */
export const FROM_HISTORY = "[^$]{0,60}history";

/** The owner types a booking on the open ticket's page and saves it. */
export async function bookingType(page: Page, usd: number) {
	const box = ticketDetail(page).getByLabel(BOOKING_LABEL).first();
	await box
		.waitFor({ timeout: 5000 })
		.catch(() => assert.fail("the ticket page has a Booking box"));
	await box.fill(String(usd));
	await ticketDetail(page).getByRole("button", { name: SAVE_BOOKING }).click();
}

/** The section says "5-hour total … $N … automatic|manual"; N is within `off` of `usd`. */
export const totalShown = (
	section: Locator,
	usd: number,
	source: "automatic" | "manual",
	off = 0,
) =>
	eventually(async () => {
		const text = ((await section.textContent()) ?? "").replace(/\s+/g, " ");
		const m =
			/5-hour total[^$]{0,40}\$([\d,]+(?:\.\d+)?)[^$]{0,40}?(automatic|manual)/i.exec(
				text,
			);
		assert.ok(
			m,
			`the agent's Details section shows a 5-hour total and its source: ${text}`,
		);
		const n = Number(m[1].replaceAll(",", ""));
		assert.ok(
			Math.abs(n - usd) <= usd * off + 0.005,
			`a total of $${n}, not about $${usd}`,
		);
		assert.equal(m[2].toLowerCase(), source);
	}, 8000);

/** The owner types a total ("" clears it) in the agent's Details section and saves it. */
export async function totalType(section: Locator, value: string) {
	const box = section.getByLabel(TOTAL_LABEL).first();
	await box
		.waitFor({ timeout: 5000 })
		.catch(() =>
			assert.fail("the agent's Details section has a 5-hour total box"),
		);
	await box.fill(value);
	await section.getByRole("button", { name: SAVE_TOTAL }).click();
}

/** Sets the account's manual total through `agent`, past the page. */
export async function totalSet(
	w: FinishWorld,
	runner: RunnerId,
	agent: string,
	total: number,
) {
	const path = `/runners/${runner}/settings`;
	const r = await agentApi(w.http, "PUT", path, {
		agents: { [agent]: { total } },
	});
	assert.equal(r.status, 200, `PUT ${path}: ${r.json.error}`);
}

/** A ticket booked at `usd` while a draft, then approved. */
export async function bookedReady(
	w: FinishWorld,
	d: DeviceClient,
	title: string,
	usd: number,
	priority: Priority = "medium",
) {
	const { id } = w.tickets.create(
		{
			title,
			repo: "fox",
			story: `${title}.`,
			acceptance: ["Do it"],
			priority,
		},
		"user",
	);
	const path = `/tickets/${id}/booking`;
	const r = await agentApi(w.http, "POST", path, { usd });
	assert.equal(r.status, 200, `POST ${path}: ${r.json.error}`);
	w.tickets.setStatusByUser(
		id,
		"ready",
		undefined,
		await signAuthorization(d.key, finishTicket(w, id)),
	);
	return id;
}

/** A done ticket with `criteria` criteria that cost `usd` on NOVA. */
export function bookingPast(
	w: FinishWorld,
	weight: Weight,
	criteria: number,
	usd: number,
) {
	const { id } = w.tickets.create(
		{
			title: `Past ${weight} ${criteria}`,
			repo: "fox",
			story: "Done long ago.",
			acceptance: Array.from({ length: criteria }, (_, i) => `Part ${i + 1}`),
			weight,
		},
		"user",
	);
	tamperTicket(join(w.dir, "hub.db"), id, (t) => {
		t.status = "done";
		t.costs = { nova: usd };
		t.costUsd = usd;
	});
}

/** claude reports `five` (0..1) 5-hour use on `agent`, in a turn that costs nothing. */
export async function bookingUse(
	d: DeviceClient,
	runner: RunnerId,
	agent: string,
	five: number,
) {
	await gateChat(d, runner, agent, `COST 0\nRATE ${five} 0.1 3600 172800`);
	await waitFor(() => {
		const v = agentViews(d, runner)?.find((a) => a.id === agent) as
			| { quota?: { windows?: Record<string, { utilization: number }> } }
			| undefined;
		return v?.quota?.windows?.five_hour?.utilization === five;
	}, `the hub has ${agent}'s ${five}`);
}

/** Another turn of session `sid`; resolves when it is over. */
export async function bookingTurn(
	w: FinishWorld,
	d: DeviceClient,
	runner: RunnerId,
	sid: string,
	text: string,
) {
	const results = await turnsOf(w, runner, sid);
	const a = await d.command(
		"session.send",
		{ sessionId: sid, text },
		undefined,
		runner,
	);
	assert.equal(a.ok, true, a.error ?? "");
	await waitFor(
		async () => (await turnsOf(w, runner, sid)) > results,
		`a turn of ${sid}`,
	);
}
const turnsOf = async (w: FinishWorld, runner: RunnerId, sid: string) =>
	(await sessionOut(w, runner, sid)).split('"type":"result"').length;

/** The running ticket's session spends until the hub has it at `usd`. */
export async function bookingSpend(
	w: FinishWorld,
	d: DeviceClient,
	id: number,
	sid: string,
	usd: number,
) {
	await sessionIdle(w, "nova", sid);
	// The brief's turn costs 0.001.
	await waitFor(() => finishTicket(w, id).costUsd, "its first cost");
	const more = usd - (finishTicket(w, id).costUsd ?? 0);
	await bookingTurn(w, d, "nova", sid, `COST ${more.toFixed(3)}`);
	await waitFor(
		() => Math.abs((finishTicket(w, id).costUsd ?? 0) - usd) < 0.01,
		`ticket ${id} cost ${usd}`,
	);
	assert.equal(finishTicket(w, id).status, "running");
}

/**
 * A message whose turn first reports `five` use of the 5-hour window ending
 * at `resetsAt` (s; the same window in every turn), then costs `usd`.
 */
export function bookingMeasure(five: number, resetsAt: number, usd: number) {
	const status = "allowed";
	const event = {
		type: "rate_limit_event",
		rate_limit_info: {
			status,
			resetsAt,
			rateLimitType: "five_hour",
			overageStatus: "rejected",
			isUsingOverage: false,
			unifiedWindows: {
				five_hour: { utilization: five, resetsAt, status },
				seven_day: { utilization: 0.1, resetsAt: resetsAt + 172_800, status },
			},
		},
	};
	const line = Buffer.from(JSON.stringify(event)).toString("base64");
	return `EMIT ${line}\nCOST ${usd}`;
}

/** The automatic 5-hour total the section shows, in USD. */
export async function totalAutomatic(section: Locator) {
	const text = ((await section.textContent()) ?? "").replace(/\s+/g, " ");
	const m =
		/5-hour total[^$]{0,40}\$([\d,]+(?:\.\d+)?)[^$]{0,40}?automatic/i.exec(
			text,
		);
	assert.ok(m, `the card shows an automatic 5-hour total: ${text}`);
	return Number(m[1].replaceAll(",", ""));
}

/**
 * Draft `id` goes the whole way to done through the hub's own transitions
 * (approved, started, handed in, marked done), having cost `usd` on NOVA.
 */
export async function bookingFinish(
	w: FinishWorld,
	d: DeviceClient,
	id: number,
	usd: number,
) {
	const grant = await signAuthorization(d.key, finishTicket(w, id));
	const sid = `past-${id}`;
	// No await from here on: the scheduler never sees it ready.
	w.tickets.setStatusByUser(id, "ready", undefined, grant);
	w.tickets.start(id, sid, "nova");
	w.tickets.setCost(id, usd, "nova");
	w.tickets.sessionOp(id, sid, "status", { status: "review" });
	w.tickets.setStatusByUser(id, "done");
	assert.equal(finishTicket(w, id).status, "done");
}
