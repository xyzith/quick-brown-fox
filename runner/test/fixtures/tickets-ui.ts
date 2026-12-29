/**
 * The 工單 tab (<fox-tickets>, FOX-26) as the browser e2e tests drive it:
 * a page paired once per test file (fixtures/browser.ts), and locators for
 * the list, a ticket's detail and the draft editor. Replaces the DOM shim
 * the old TicketsView tests ran on.
 */
import type { Locator, Page } from "playwright";
import {
	type AdminPage,
	launchBrowser,
	openAdmin,
	pairInPage,
} from "./browser.ts";

export type TicketsPage = AdminPage & { refreshHeaders(): Promise<void> };

/**
 * One page on `http`, paired with the NOVA runner on `controlSocket` the
 * first time it is asked for (the runner must be approved and online then).
 * Later calls refresh its Access JWT (long test files outlive one).
 */
export function pairedPage(
	http: () => string,
	headers: () => Promise<Record<string, string>>,
	controlSocket: () => string,
) {
	let made: Promise<TicketsPage> | undefined;
	return async (): Promise<TicketsPage> => {
		await launchBrowser();
		made ??= (async () => {
			const a = await openAdmin(http(), headers);
			await pairInPage(a.page, controlSocket(), "Playwright 工單");
			await a.page.locator("nav.tabs").waitFor({ state: "visible" });
			return a;
		})();
		const a = await made;
		await a.refreshHeaders();
		return a;
	};
}

export const ticketsTab = (page: Page) =>
	page.locator("fox-app main > fox-tickets");
export const ticketList = (page: Page) =>
	ticketsTab(page).locator("fox-ticket-list");
export const ticketRow = (page: Page, id: number) =>
	ticketList(page).locator(`button.session[data-ticket="${id}"]`);
export const ticketDetail = (page: Page) =>
	ticketsTab(page).locator("fox-ticket-detail");
export const ticketForm = (page: Page) =>
	ticketsTab(page).locator("fox-ticket-form");
export const ticketNew = (page: Page) =>
	ticketsTab(page).locator("fox-ticket-new");
/** The tab's <fox-toast> text (FOX-86). */
export const ticketToast = (page: Page) =>
	ticketsTab(page).locator("fox-toast .text");

/**
 * The 工單 tab, reloaded: its tab button loads the list (and the open
 * ticket) again. Needed after a test changes tickets behind the hub's back
 * (TicketStore calls, tamper), which pushes no hint.
 */
export async function reloadTickets(page: Page) {
	await page
		.locator("nav.tabs")
		.getByRole("button", { name: "Tickets", exact: true })
		.click();
	await ticketList(page).waitFor();
}

/** The page reloaded with the default filter (drafts and review shown), 工單 tab loaded. */
export async function resetTicketFilter(page: Page) {
	await page.evaluate(() => localStorage.removeItem("fox.ticketFilter"));
	await page.reload();
	await page.locator("nav.tabs").waitFor({ state: "visible" });
	await reloadTickets(page);
}

/** Ticket ids the list shows, in order. */
export const shownIds = (page: Page) =>
	ticketList(page)
		.locator("button.session")
		.evaluateAll((bs) =>
			bs.map((b) => Number((b as HTMLElement).dataset.ticket)),
		);

/** Click ticket `id` in a freshly loaded list; resolves when its detail shows. */
export async function openTicket(page: Page, id: number) {
	await reloadTickets(page);
	await ticketRow(page, id).click();
	await ticketHead(page, id).waitFor();
}

/** The detail's title line of ticket `id` (「FOX-id title」 after its priority icon). */
export const ticketHead = (page: Page, id: number) =>
	ticketDetail(page)
		.locator(".chat-head strong")
		.filter({ hasText: new RegExp(`^FOX-${id} `) });

/** The detail's status line: the repo tag (FOX-239, `tint`), the status tag, then 「 Light · repo …」. */
export const detailSub = (page: Page) =>
	ticketDetail(page).locator(".chat-head .sub");

/** The status tag in a ticket's status line (row or detail): the one that is not the tinted repo tag (FOX-239). */
export const STATUS_TAG = "fox-tag:not([tint])";

/** The priority icon in `scope` (FOX-237), e.g. 「High priority」. */
export const prioIcon = (scope: Locator, priority: "High" | "Medium" | "Low") =>
	scope.getByRole("img", { name: `${priority} priority`, exact: true });

/** A button in `scope` by its exact text. */
export const button = (scope: Locator, name: string) =>
	scope.getByRole("button", { name, exact: true });

/** The link to its planner's chat in `scope`, a follow-up or a Daily tests row. */
export const planLink = (scope: Locator) =>
	scope.getByRole("link", { name: "Planning (open the chat)", exact: true });

/** After Make draft in `scope`: the planner its `planLink` names, once it shows (FOX-295). */
export async function plannerLinked(scope: Locator) {
	const href = await planLink(scope).getAttribute("href", { timeout: 15_000 });
	return (href ?? "").slice("#/chat/".length);
}

/** The NOVA and Rho lines over the list, as text. */
export async function runnerRows(page: Page) {
	return ticketList(page)
		.locator("div.autostart")
		.evaluateAll((ds) =>
			ds.map((d) => ({
				rho: (d as HTMLElement).dataset.runner === "rho",
				text: d.textContent ?? "",
			})),
		);
}
