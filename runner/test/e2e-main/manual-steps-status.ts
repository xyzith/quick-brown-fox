/**
 * FOX-199: a prerequisite that is done with an open after-accept manual
 * step holds nothing. A module of e2e-main.test.ts.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { Page } from "playwright";
import type { MainCtx } from "../fixtures/e2e-main.ts";
import { type StoredManualStep, seedStep } from "../fixtures/manual-steps.ts";
import {
	button,
	openTicket,
	reloadTickets,
	ticketDetail,
	ticketList,
	ticketRow,
} from "../fixtures/tickets-ui.ts";
import { gitRepo, waitFor } from "../fixtures/util.ts";

const FILTER_KEY = "fox.ticketFilter";

export function register(ctx: MainCtx) {
	const { approve, listed, quietNova, tamper, tickets } = ctx;

	describe("done tickets with open after-accept steps show as Manual steps (FOX-199)", () => {
		before(quietNova);
		const made: number[] = [];
		const opened: string[] = [];

		const make = (
			title: string,
			repo: string,
			extra: { dependsOn?: number[] } = {},
		) => {
			const { id } = tickets.create(
				{
					title,
					repo,
					story: "s",
					acceptance: ["Given a, When b, Then c"],
					...extra,
				},
				"user",
			);
			made.push(id);
			return id;
		};
		const setSteps = (id: number, steps: StoredManualStep[]) =>
			tamper(id, (t) => {
				(t as unknown as { manualSteps: StoredManualStep[] }).manualSteps =
					steps;
			});
		/** A done ticket with these manual steps. */
		const makeDone = (
			title: string,
			steps: StoredManualStep[],
			repo = ctx.NOVA_NAME,
		) => {
			const id = make(title, repo);
			tamper(id, (t) => {
				t.status = "done";
			});
			setSteps(id, steps);
			return id;
		};

		/** The Tickets tab, loaded with `filter` saved in the browser (null: none). */
		const load = async (filter: string | null) => {
			const p = (await ctx.ticketsPage()).page;
			await p.evaluate(
				([key, value]) => {
					if (value === null) localStorage.removeItem(key);
					else localStorage.setItem(key, value);
				},
				[FILTER_KEY, filter] as [string, string | null],
			);
			await reload(p);
			return p;
		};
		const reload = async (p: Page) => {
			await p.reload();
			await reloadTickets(p);
			await ticketList(p).locator("button.session").first().waitFor();
		};

		before(async () => {
			await waitFor(
				() => ctx.runner.hubConnected && ctx.device.isOnline("nova"),
				"runner and device online",
				15_000,
			);
			// Always shown, so a loaded list is never empty.
			make("Plain draft", ctx.NOVA_NAME);
		});
		after(async () => {
			for (const sessionId of opened)
				await ctx.device.command("session.close", { sessionId });
			// The page's list holds the filter it loaded: reload it too.
			await load(null);
			for (const id of made) {
				setSteps(id, []);
				if (tickets.get(id)?.status !== "done")
					tickets.setStatusByUser(id, "cancelled");
			}
		});

		test("a prerequisite that is done with an open after step holds nothing: the ticket is not waiting and Start starts it [FOX-199 AC5]", async () => {
			const repo = listed(gitRepo(join(ctx.tmp, "manual-status-repo")));
			const a = makeDone("Prerequisite", [seedStep(1, "after")], repo);
			const b = make("Depends on it", repo, { dependsOn: [a] });
			await approve(b);
			const p = await load(null);
			await openTicket(p, b);
			assert.doesNotMatch(
				(await ticketRow(p, b).textContent()) ?? "",
				/Waiting on prerequisites/,
			);
			const text = (await ticketDetail(p).textContent()) ?? "";
			assert.match(text, new RegExp(`Depends on: FOX-${a} \\(Done\\)`));
			assert.doesNotMatch(text, /Waiting for FOX-/);
			const start = button(ticketDetail(p), "Start");
			await waitFor(async () => !(await start.isDisabled()), "Start enabled");
			await start.click();
			await waitFor(() => tickets.get(b)?.status === "running", "B running");
			opened.push(...(tickets.get(b)?.sessions ?? []));
		});
	});
}
