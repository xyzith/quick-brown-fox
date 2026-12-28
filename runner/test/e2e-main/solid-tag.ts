/**
 * FOX-90: 「會衝突」 is a <fox-tag solid tone="bad"> (--bad background,
 * --on-signal text; 優先序「高」 is an icon since FOX-237), and tags without `solid` keep their look,
 * in the 工單 tab in Chromium. A module of e2e-main.test.ts.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import { before, describe, test } from "node:test";
import type { Locator, Page } from "playwright";
import type { MainCtx } from "../fixtures/e2e-main.ts";
import { msBox } from "../fixtures/multi-select.ts";
import { colorOf, tagLook, tagsReady } from "../fixtures/tag.ts";
import {
	openTicket,
	prioIcon,
	resetTicketFilter,
	STATUS_TAG,
	ticketHead,
	ticketList,
	ticketRow,
} from "../fixtures/tickets-ui.ts";
import { gitRepo, waitFor } from "../fixtures/util.ts";

export function register(ctx: MainCtx) {
	const { listed, quietNova, tamper, tickets, ticketsPage } = ctx;
	describe("solid <fox-tag> for 會衝突 (FOX-90)", () => {
		before(quietNova);
		let repo: string;
		let high: number;
		let conflict: number;
		const HEAD = "a".repeat(40);

		const make = (title: string, priority?: "high") =>
			tickets.create(
				{
					title,
					repo,
					story: `身為擁有者，我想要${title}。`,
					acceptance: [`Given ${title}, When 看, Then 有`],
					...(priority && { priority }),
				},
				"user",
			).id;

		before(async () => {
			await waitFor(
				() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
				"runner and device online",
				15_000,
			);
			repo = listed(gitRepo(join(ctx.tmp, "solid-tag-repo")));
			high = make("FOX-90 高優先序", "high");
			conflict = make("FOX-90 會衝突");
			// In review with a hand-in whose trial merge into the base conflicts.
			tamper(conflict, (t) => {
				t.status = "review";
				t.delivery = { branch: "fox/solid", head: HEAD, at: t.updatedAt };
				t.mergeCheck = {
					head: HEAD,
					base: "main",
					baseHead: "b".repeat(40),
					files: ["a.ts"],
					at: t.updatedAt,
				};
			});
		});

		/** The page with the default filter (drafts and review shown), 工單 tab loaded. */
		const page = async () => {
			const p = (await ticketsPage()).page;
			await resetTicketFilter(p);
			return p;
		};

		/** Asserts `tag` is a solid bad <fox-tag> saying `text`: --bad background, --on-signal text. */
		const assertSolidBad = async (
			p: Page,
			line: Locator,
			tag: Locator,
			text: string,
		) => {
			// The line is shown and says it (today as a hand-written span).
			await line.waitFor();
			assert.match((await line.textContent()) ?? "", new RegExp(text));
			await tagsReady(p);
			assert.equal(await tag.count(), 1, `one <fox-tag> 「${text}」`);
			assert.equal(await tag.getAttribute("solid"), "", "solid attribute");
			assert.equal(await tag.getAttribute("tone"), "bad");
			const t = await tagLook(tag);
			assert.equal(t.name, "fox-tag");
			assert.equal(t.text, text);
			assert.equal(t.background, await colorOf(p, "--bad"), "--bad background");
			assert.equal(
				t.color,
				await colorOf(p, "--on-signal"),
				"--on-signal text",
			);
		};

		/** The <fox-tag> saying `text` in the row's title line. */
		const titleTag = (p: Page, id: number, text: string) =>
			ticketRow(p, id)
				.locator("span.title > fox-tag")
				.filter({ hasText: new RegExp(`^${text}$`) });

		// FOX-237: 高 is an icon before the title (priority-icon.ts), no longer a tag.
		test("a high-priority ticket's list row and detail: no solid 「高」 tag, its priority is an icon in --bad [FOX-90 AC1]", async () => {
			const p = await page();
			await openTicket(p, high);
			for (const title of [
				ticketRow(p, high).locator("span.title"),
				ticketHead(p, high),
			]) {
				const icon = prioIcon(title, "High");
				await icon.waitFor();
				assert.equal(
					await icon.evaluate((e) => getComputedStyle(e).color),
					await colorOf(p, "--bad"),
				);
				assert.equal(await title.locator("fox-tag[solid]").count(), 0);
			}
		});

		test("a review ticket whose merge check conflicts shows 「會衝突」 in the list as the same solid bad <fox-tag> [FOX-90 AC2]", async () => {
			const p = await page();
			await assertSolidBad(
				p,
				ticketRow(p, conflict).locator("span.title"),
				titleTag(p, conflict, "Conflicts"),
				"Conflicts",
			);
			assert.equal(
				await ticketRow(p, conflict).locator("span.merge-conflict").count(),
				0,
			);
		});

		test("tags without solid keep their look: a status tag outlined in its tone (no background), a chosen filter value filled with --hover and no border [FOX-90 AC3]", async () => {
			const p = await page();
			const status = ticketRow(p, conflict).locator(`span.sub > ${STATUS_TAG}`);
			await status.waitFor();
			await tagsReady(p);
			assert.equal(await status.getAttribute("solid"), null);
			const s = await tagLook(status);
			const ask = await colorOf(p, "--ask");
			assert.equal(s.color, ask, "status text in --ask");
			assert.equal(s.border, ask, "status border in --ask");
			assert.equal(s.borderWidth, "1px");
			assert.equal(s.background, "rgba(0, 0, 0, 0)", "no background");
			const ms = ticketList(p).locator("fox-multi-select");
			await msBox(ms).waitFor();
			const chosen = ms.locator("fox-tag").first();
			await chosen.waitFor();
			await tagsReady(p);
			assert.equal(await chosen.getAttribute("solid"), null);
			const c = await tagLook(chosen);
			assert.equal(c.background, await colorOf(p, "--hover"));
			assert.equal(c.borderWidth, "0px", "no border");
			const inherited = await chosen.evaluate(
				(e) =>
					getComputedStyle(
						e.parentNode instanceof ShadowRoot
							? e.parentNode.host
							: (e.parentElement as Element),
					).color,
			);
			assert.equal(c.color, inherited, "text colour inherited");
		});
	});
}
