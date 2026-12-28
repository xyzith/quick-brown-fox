/**
 * FOX-199: a done ticket with an open after-accept manual step shows as
 * "Manual steps" in the list, the detail and the status filter, and the
 * default filter keeps it. A module of e2e-main.test.ts.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { Locator, Page } from "playwright";
import type { MainCtx } from "../fixtures/e2e-main.ts";
import {
	listPending,
	manualItem,
	type StoredManualStep,
	seedStep,
	stepsOf,
} from "../fixtures/manual-steps.ts";
import { msOptions, msSelected, msToggle } from "../fixtures/multi-select.ts";
import {
	button,
	detailSub,
	openTicket,
	reloadTickets,
	STATUS_TAG,
	shownIds,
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
		const statuses = (p: Page) => ticketList(p).locator("fox-multi-select");
		const selected = async (p: Page) => (await msSelected(statuses(p))).sort();
		const rowTag = (p: Page, id: number) =>
			ticketRow(p, id).locator(`span.sub > ${STATUS_TAG}`);
		const detailTag = (p: Page) => detailSub(p).locator(STATUS_TAG).first();
		/** Waits until the tag reads `text` in `tone`. */
		const hasTag = async (tag: Locator, text: string, tone?: string) => {
			let got = "";
			await waitFor(
				async () => {
					got = (await tag.count()) ? ((await tag.textContent()) ?? "") : "";
					return got === text;
				},
				`status tag "${text}"`,
				5000,
			).catch((e: Error) => {
				throw new Error(`${e.message}; it reads "${got}"`);
			});
			if (tone) assert.equal(await tag.getAttribute("tone"), tone);
		};
		const inList = (p: Page, id: number, yes: boolean) =>
			waitFor(
				async () => (await shownIds(p)).includes(id) === yes,
				`FOX-${id} ${yes ? "in" : "out of"} the list`,
				5000,
			);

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

		test("with no saved filter the list shows a done ticket with an open after step, tagged Manual steps, and hides a plain done one [FOX-199 AC1]", async () => {
			const open = makeDone("Open after step", [
				seedStep(1, "after"),
				seedStep(2, "after", { doneAt: new Date(0).toISOString() }),
			]);
			const plain = makeDone("All steps ticked", [
				seedStep(1, "after", { doneAt: new Date(0).toISOString() }),
			]);
			const p = await load(null);
			await inList(p, open, true);
			await hasTag(rowTag(p, open), "Manual steps", "ask");
			assert.equal(
				await listPending(p, open).textContent(),
				"1 manual step left",
			);
			assert.ok(!(await shownIds(p)).includes(plain), "plain done hidden");
			assert.ok((await selected(p)).includes("Manual steps"));
			assert.equal(tickets.get(open)?.status, "done", "stored status");
		});

		test("ticking every step in the detail turns the tag to Done and drops the ticket from the default list; unticking one brings both back [FOX-199 AC2]", async () => {
			const id = makeDone("Tick them all", [
				seedStep(1, "after"),
				seedStep(2, "after"),
			]);
			const p = await load(null);
			await inList(p, id, true);
			await openTicket(p, id);
			await hasTag(detailTag(p), "Manual steps", "ask");
			const box = (mid: string) =>
				manualItem(p, mid).locator("input[type=checkbox]");
			await box("M1").click();
			await waitFor(() => stepsOf(tickets.get(id))[0].doneAt, "M1 done");
			await hasTag(detailTag(p), "Manual steps", "ask");
			await box("M2").click();
			await hasTag(detailTag(p), "Done");
			await inList(p, id, false);
			await box("M1").click();
			await hasTag(detailTag(p), "Manual steps", "ask");
			await inList(p, id, true);
			await hasTag(rowTag(p, id), "Manual steps", "ask");
		});

		test("the status filter on Manual steps alone shows only those tickets; on Done alone only the plain done ones [FOX-199 AC3]", async () => {
			const open = makeDone("Filter: open step", [seedStep(1, "after")]);
			const plain = makeDone("Filter: plain done", []);
			const p = await load(null);
			assert.ok(
				(await msOptions(statuses(p))).includes("Manual steps"),
				"the filter has a Manual steps option",
			);
			for (const [label, shown, hidden] of [
				["Manual steps", open, plain],
				["Done", plain, open],
			] as const) {
				const now = await selected(p);
				await msToggle(
					statuses(p),
					...(now.includes(label) ? [] : [label]),
					...now.filter((l) => l !== label),
				);
				assert.deepEqual(await selected(p), [label]);
				await inList(p, shown, true);
				await inList(p, hidden, false);
				const tags = await ticketList(p)
					.locator(`button.session span.sub > ${STATUS_TAG}`)
					.allTextContents();
				assert.deepEqual([...new Set(tags)], [label], "every row's tag");
			}
		});

		test("an old saved filter gets Manual steps ticked once and keeps the rest; unticked it stays so after a reload; an old empty one stays show-all [FOX-199 AC4]", async () => {
			const open = makeDone("Old filter: open step", [seedStep(1, "after")]);
			const plain = makeDone("Old filter: plain done", []);
			const elsewhere = makeDone(
				"Old filter: other repo",
				[seedStep(1, "after")],
				ctx.OTHER_NAME,
			);
			const repo = (p: Page) =>
				ticketList(p).getByRole("combobox", { name: "Repo" }).inputValue();
			// As the page saved it before this ticket.
			const p = await load(
				`{"statuses":["draft","review"],"repo":${JSON.stringify(ctx.NOVA_NAME)}}`,
			);
			assert.deepEqual(await selected(p), [
				"Draft",
				"In review",
				"Manual steps",
			]);
			assert.equal(await repo(p), ctx.NOVA_NAME);
			await inList(p, open, true);
			await inList(p, plain, false);
			await inList(p, elsewhere, false);

			await msToggle(statuses(p), "Manual steps");
			await inList(p, open, false);
			await reload(p);
			assert.deepEqual(await selected(p), ["Draft", "In review"]);
			assert.equal(await repo(p), ctx.NOVA_NAME);
			await inList(p, open, false);

			await load('{"statuses":[],"repo":""}');
			assert.deepEqual(await selected(p), []);
			for (const id of [open, plain, elsewhere]) await inList(p, id, true);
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
