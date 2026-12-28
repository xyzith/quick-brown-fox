/**
 * FOX-75: a ticket's manual steps (人工步驟) as the e2e tests drive them:
 * the owner API, a stored step to seed with `tamper`, and locators for the
 * detail's 人工步驟 section and the list's 「待人工 N」.
 */
import type { Page } from "playwright";
import { ownerHeaders } from "./access.ts";
import { ticketDetail, ticketRow } from "./tickets-ui.ts";

/** What the hub stores per step (shared's ManualStep). */
export interface StoredManualStep {
	id: string;
	title: string;
	note: string;
	when: "before" | "after";
	by: string;
	createdAt: string;
	doneAt?: string;
}

/** A step as the hub would store it, for seeding a ticket with tamper. */
export function seedStep(
	n: number,
	when: "before" | "after",
	more: Partial<StoredManualStep> = {},
): StoredManualStep {
	return {
		id: `M${n}`,
		title: `步驟 ${n}`,
		note: `說明 ${n}`,
		when,
		by: "user",
		createdAt: new Date(0).toISOString(),
		...more,
	};
}

/** A ticket's manual steps, legacy (missing) as []. */
export const stepsOf = (t: unknown): StoredManualStep[] =>
	((t as { manualSteps?: StoredManualStep[] } | undefined)?.manualSteps ??
		[]) as StoredManualStep[];

/**
 * The owner API under /admin/api/tickets/:id/manual…, with the owner's
 * Access JWT and X-Fox. → status and parsed JSON body.
 */
export async function manualApi(
	base: string,
	method: "POST" | "DELETE",
	id: number,
	path: string,
	body?: unknown,
): Promise<{ status: number; body: { error?: string; ticket?: unknown } }> {
	const res = await fetch(
		`${base.replace(/^ws:/, "http:")}/admin/api/tickets/${id}/manual${path}`,
		{
			method,
			headers: {
				...(await ownerHeaders()),
				"X-Fox": "1",
				"Content-Type": "application/json",
			},
			...(body !== undefined && { body: JSON.stringify(body) }),
		},
	);
	const text = await res.text();
	let parsed: { error?: string; ticket?: unknown } = {};
	try {
		parsed = JSON.parse(text);
	} catch {
		parsed = { error: text };
	}
	return { status: res.status, body: parsed };
}

/** The detail's row of step `mid`. */
export const manualItem = (page: Page, mid: string) =>
	ticketDetail(page).locator(`div.manual-step[data-manual="${mid}"]`);
/** Every step row in the detail. */
export const manualItems = (page: Page) =>
	ticketDetail(page).locator("div.manual-step");
/** The detail's add form. */
export const manualAdd = (page: Page) =>
	ticketDetail(page).locator("form.manual-add");
/** The 「待人工 N」 / 「還有 N 個…」 mark in the list row or the detail. */
export const listPending = (page: Page, id: number) =>
	ticketRow(page, id).locator("span.manual-pending");
export const detailPending = (page: Page) =>
	ticketDetail(page).locator("span.manual-pending");

/**
 * The list with every status shown (done and cancelled included; the
 * default filter hides them), until `restore` puts the default back.
 */
export async function showAllStatuses(page: Page) {
	await page.evaluate(() =>
		localStorage.setItem(
			"fox.ticketFilter",
			JSON.stringify({ statuses: [], repo: "" }),
		),
	);
	await page.reload();
	await page.locator("nav.tabs").waitFor({ state: "visible" });
	return async () => {
		await page.evaluate(() => localStorage.removeItem("fox.ticketFilter"));
		await page.reload();
		await page.locator("nav.tabs").waitFor({ state: "visible" });
	};
}
