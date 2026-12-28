/**
 * FOX-237: a coloured priority icon in front of a ticket's title (before
 * FOX-N), in the Tickets tab's list and detail in Chromium: its shape, its
 * colour, its name and hint, the old "High" tag and "… priority" text gone,
 * and a priority changed in the page. A module of e2e-main.test.ts.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import { before, describe, test } from "node:test";
import type { Locator, Page } from "playwright";
import type { MainCtx } from "../fixtures/e2e-main.ts";
import { colorOf } from "../fixtures/tag.ts";
import {
	detailSub,
	openTicket,
	reloadTickets,
	resetTicketFilter,
	ticketDetail,
	ticketHead,
	ticketRow,
} from "../fixtures/tickets-ui.ts";
import { gitRepo, waitFor } from "../fixtures/util.ts";

const LEVELS = [
	{
		priority: "high",
		name: "High priority",
		shape: "chevrons-up",
		tone: "--bad",
	},
	{
		priority: "medium",
		name: "Medium priority",
		shape: "equal",
		tone: "--fresh",
	},
	{
		priority: "low",
		name: "Low priority",
		shape: "chevron-down",
		tone: "--run",
	},
] as const;
type Level = (typeof LEVELS)[number];
type Priority = Level["priority"];

export function register(ctx: MainCtx) {
	const { listed, quietNova, tickets, ticketsPage } = ctx;
	describe("the priority icon before a ticket's title (FOX-237)", () => {
		before(quietNova);
		let repo: string;
		let ids: Record<Priority, number>;
		/** Loaded once: no test changes the filter or another test's ticket. */
		let p: Page;

		// Titles never name a priority: the tests look for that text.
		const make = (title: string, priority: Priority) =>
			tickets.create(
				{
					title,
					repo,
					story: `As the owner I want ${title}.`,
					acceptance: [`Given ${title}, When shown, Then it is there`],
					priority,
				},
				"user",
			).id;

		before(async () => {
			await waitFor(
				() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
				"runner and device online",
				15_000,
			);
			repo = listed(gitRepo(join(ctx.tmp, "kite-repo")));
			ids = {
				high: make("Red kite", "high"),
				medium: make("Yellow kite", "medium"),
				low: make("Blue kite", "low"),
			};
			p = (await ticketsPage()).page;
			await resetTicketFilter(p);
		});

		const rowTitle = (id: number) => ticketRow(p, id).locator("span.title");

		/** The title's first sprite icon: its shape, colour and place; undefined without one. */
		const iconOf = (title: Locator) =>
			title.evaluate((node) => {
				const use = node.querySelector("svg use");
				const svg = use?.closest("svg");
				if (!use || !svg) return undefined;
				const walk = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
				let ref: Text | undefined;
				for (let n = walk.nextNode(); n; n = walk.nextNode())
					// An <svg><title> is a name, not text on the page.
					if (n.textContent?.trim() && !n.parentElement?.closest("svg")) {
						ref = n as Text;
						break;
					}
				const range = document.createRange();
				if (ref) range.selectNodeContents(ref);
				const box = svg.getBoundingClientRect();
				const text = range.getClientRects()[0];
				return {
					href: use.getAttribute("href") ?? "",
					color: getComputedStyle(use).color,
					visible: box.width > 0 && box.height > 0,
					// The first text of the title, and whether the icon precedes it.
					text: ref?.textContent?.trim() ?? "",
					before: Boolean(
						ref &&
							svg.compareDocumentPosition(ref) &
								Node.DOCUMENT_POSITION_FOLLOWING,
					),
					leftOf: Boolean(text && box.right <= text.left + 0.5),
				};
			});

		/** Asserts `title` starts with `level`'s icon, then FOX-`id`. */
		const assertIcon = async (title: Locator, id: number, level: Level) => {
			await title.waitFor();
			const i = await iconOf(title);
			assert.ok(i, `no icon in the title of FOX-${id} (${level.priority})`);
			assert.match(
				i.href,
				new RegExp(`^/admin/assets/[^/]+/icons\\.svg#${level.shape}$`),
			);
			assert.equal(i.color, await colorOf(p, level.tone), level.tone);
			assert.ok(i.visible, "the icon has a size");
			assert.match(i.text, new RegExp(`^FOX-${id}\\b`));
			assert.ok(i.before, "the icon comes before FOX-N");
			assert.ok(i.leftOf, "the icon is drawn left of FOX-N");
		};

		for (const level of LEVELS) {
			const { priority, shape, tone, name } = level;

			test(`list: a ${priority} ticket's title starts with ${shape} in ${tone}, before FOX-N [FOX-237 AC1]`, async () => {
				await reloadTickets(p);
				const id = ids[priority];
				await assertIcon(rowTitle(id), id, level);
			});

			test(`detail: a ${priority} ticket's title starts with ${shape} in ${tone}, before FOX-N [FOX-237 AC2]`, async () => {
				const id = ids[priority];
				await openTicket(p, id);
				await assertIcon(ticketHead(p, id), id, level);
			});

			test(`list and detail: a ${priority} ticket has no "High" tag and no "… priority" text [FOX-237 AC3]`, async () => {
				const id = ids[priority];
				await openTicket(p, id);
				await detailSub(p).waitFor();
				for (const [where, box] of [
					["list row", ticketRow(p, id)],
					["detail head", ticketDetail(p).locator(".chat-head")],
				] as const) {
					// biome-ignore lint/performance/useDomNodeTextContent: an <svg><title> (the icon's name) is not shown text.
					const text = await box.innerText();
					assert.match(text, new RegExp(`FOX-${id} `), where);
					assert.doesNotMatch(text, /priority/i, where);
					assert.equal(
						await box
							.locator("fox-tag")
							.filter({ hasText: /^\s*High\s*$/ })
							.count(),
						0,
						`${where}: no "High" tag`,
					);
				}
			});

			test(`list and detail: a ${priority} ticket's icon is found by role and name and hints "${name}" [FOX-237 AC4]`, async () => {
				const id = ids[priority];
				await openTicket(p, id);
				for (const [where, title] of [
					["list row", rowTitle(id)],
					["detail title", ticketHead(p, id)],
				] as const) {
					const img = title.getByRole("img", { name, exact: true });
					assert.equal(await img.count(), 1, `${where}: one img "${name}"`);
					// What the browser shows on hover: the nearest title attribute of
					// an HTML element, or an <svg>'s own <title>.
					const hint = await img.evaluate(
						(e) =>
							e.querySelector("title")?.textContent ??
							(e.closest("[title]:not(svg)") as HTMLElement | null)?.title,
					);
					assert.equal(hint, name, `${where}: the hover hint`);
				}
			});
		}

		test("changing the Priority select swaps the icon in the detail and the list, without a page reload [FOX-237 AC5]", async () => {
			const id = make("Changing kite", "medium");
			await openTicket(p, id);
			await p.evaluate(() => {
				(window as unknown as { fox237: number }).fox237 = 1;
			});
			const [high, medium, low] = LEVELS;
			await assertIcon(ticketHead(p, id), id, medium);
			await assertIcon(rowTitle(id), id, medium);
			for (const level of [high, low, medium]) {
				await ticketDetail(p)
					.getByRole("combobox", { name: "Priority" })
					.selectOption(level.priority);
				for (const title of [ticketHead(p, id), rowTitle(id)]) {
					await waitFor(
						async () =>
							(await iconOf(title))?.href.endsWith(`#${level.shape}`) ?? false,
						`the ${level.shape} icon`,
						10_000,
					);
					await assertIcon(title, id, level);
				}
			}
			assert.equal(
				await p.evaluate(
					() => (window as unknown as { fox237?: number }).fox237,
				),
				1,
				"the page did not reload",
			);
		});
	});
}
