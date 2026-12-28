/**
 * FOX-261 end to end, what comes of a weekly check: at most one refactor
 * draft, a repo skipped while its last draft waits, a week missed while the
 * runner is offline or short of quota, and the result each repo shows on the
 * Daily tests tab. Settings and start: `e2e-weekly-check.test.ts`. World,
 * page and every assumed name: `fixtures/weekly-check.ts`. Fake claude runs
 * no commands: a check session's `ticket draft create` is run here with the
 * env of its init line.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { signAuthorization } from "@fox/shared";
import { closeBrowser } from "./fixtures/browser.ts";
import { cliDraftId } from "./fixtures/concept-goals.ts";
import { chatOpened } from "./fixtures/concepts.ts";
import {
	rrDeviceKey,
	rrPath,
	rrSetup,
	rrStop,
	rrTeardown,
	rrTicket,
} from "./fixtures/repo-runners.ts";
import { runnerCli, waitFor } from "./fixtures/util.ts";
import {
	type WeeklyWorld,
	WK_DAY,
	WK_WEEK,
	weeklyChatLink,
	weeklyClose,
	weeklyDraftArgs,
	weeklyNextIs,
	weeklyNone,
	weeklyOpen,
	weeklyOpened,
	weeklyPass,
	weeklyRow,
	weeklyRowAt,
	weeklyRowIs,
	weeklyRunnerUp,
	weeklySession,
	weeklySet,
	weeklySoon,
	weeklyTicketLink,
	weeklyWorld,
} from "./fixtures/weekly-check.ts";

const SHORT = { timeout: 10_000 };

before(() => rrSetup("fox-e2e-weekly-results-", { web: true }));
afterEach(rrTeardown);
after(closeBrowser);

/** Check session `sid` makes a draft; its ticket id. */
async function drafts(x: WeeklyWorld, sid: string, title: string) {
	const { env } = await weeklySession(x.w, sid);
	return cliDraftId(await runnerCli(env, weeklyDraftArgs(title)));
}

/** A check of `repos` that has just come due. */
async function due(repos: string[]) {
	const x = await weeklyWorld();
	const at = weeklySoon(x.w);
	await weeklySet(x.page, at, repos);
	weeklyPass(x.w, at);
	return { x, at };
}

/** Week 1 left a draft on fox (win-app found nothing), both sessions closed. */
async function draftWaits() {
	const { x, at } = await due(["fox", "win-app"]);
	const fox = await weeklyOpened(x, "fox");
	const other = await weeklyOpened(x, "win-app");
	const id = await drafts(x, fox, "Fold the two lamp parsers");
	for (const sid of [fox, other]) await weeklyClose(x.d, sid);
	return { x, at, fox, other, id };
}

describe("Weekly check: drafts and results (FOX-261)", () => {
	test("a check session asks for a bug draft of high priority, then a second one: the first is a low priority refactor draft and stays so, the second is refused as one per check [FOX-261 AC4]", async () => {
		const { x } = await due(["fox"]);
		const sid = await weeklyOpened(x, "fox");
		const { env } = await weeklySession(x.w, sid);
		const wish = ["--kind", "bug", "--priority", "high"];
		const id = cliDraftId(
			await runnerCli(env, weeklyDraftArgs("Split the lamp file", ...wish)),
		);
		const isLeftAlone = () => {
			const t = rrTicket(x.w, id);
			assert.deepEqual(
				{ status: t.status, kind: t.kind, priority: t.priority, repo: t.repo },
				{ status: "draft", kind: "refactor", priority: "low", repo: "fox" },
			);
			assert.equal(t.authorization, undefined, "not approved");
			assert.deepEqual(t.sessions, [sid], "only the check's own session");
			assert.equal(t.ranOn, undefined, "not started");
		};
		isLeftAlone();

		const second = await runnerCli(env, weeklyDraftArgs("Drop the old lamp"));
		assert.notEqual(second.code, 0, `refused: ${second.stdout}`);
		assert.match(
			`${second.stderr}${second.stdout}`,
			/(at most|only|already)[^\n]*\b(one|1)\b|\b(one|1)\b[^\n]*(per|each)[^\n]*check/i,
		);
		assert.deepEqual(
			x.w.tickets.list().map((t) => t.id),
			[id],
			"one ticket",
		);
		isLeftAlone();

		// Refused or ignored, an update does not get round it either.
		await runnerCli(env, ["ticket", "draft", "update", `FOX-${id}`, ...wish]);
		isLeftAlone();
	});

	test("the last draft of a repo still waits at the next check: that repo opens nothing and shows why with a link to the draft, the other repo is checked; cancelled, the repo is checked again the week after [FOX-261 AC5]", async () => {
		const { x, at, fox, other, id } = await draftWaits();
		weeklyPass(x.w, at + WK_WEEK);
		await weeklyOpened(x, "win-app", [other]);
		await weeklyRowAt(x.page, "fox", at + WK_WEEK);
		await weeklyRowIs(x.page, "fox", /skipped|did not run/i);
		await weeklyRowIs(x.page, "fox", /draft/i);
		const row = weeklyRow(await weeklyOpen(x.page), "fox");
		await weeklyTicketLink(row, id).waitFor({ state: "visible", ...SHORT });
		await weeklyNone(x, "fox", [fox], "its draft waits");

		x.w.tickets.setStatusByUser(id, "cancelled");
		weeklyPass(x.w, at + 2 * WK_WEEK);
		await weeklyOpened(x, "fox", [fox]);
	});

	test("the last draft was approved before the next check: the repo is checked again [FOX-261 AC5]", async () => {
		const { x, at, fox, id } = await draftWaits();
		x.w.tickets.setStatusByUser(
			id,
			"ready",
			undefined,
			await signAuthorization(rrDeviceKey(), rrTicket(x.w, id)),
		);
		weeklyPass(x.w, at + WK_WEEK);
		await weeklyOpened(x, "fox", [fox]);
	});

	/** NOVA's 5-hour use, as a plain session's claude reports it; until `ok`. */
	async function use({ w, d }: WeeklyWorld, five: number, ok: boolean) {
		const ack = await d.command("session.create", {
			cwd: join(w.homes.nova, rrPath("fox")),
			// The window outlives the hub's clock at the check, minutes ahead.
			prompt: `RATE ${five} 0.1 7200 600000`,
		});
		assert.equal(ack.ok, true, ack.error ?? "");
		await waitFor(
			() => w.relay.runnerState("nova").quota?.ok === ok,
			`NOVA's quota ok: ${ok}`,
		);
	}
	const misses: {
		what: string;
		reason: RegExp;
		down(x: WeeklyWorld): Promise<unknown>;
		up(x: WeeklyWorld): Promise<unknown>;
	}[] = [
		{
			what: "the runner is offline",
			reason: /offline/i,
			down: (x) => rrStop(x.w, "nova"),
			up: async (x) => {
				await weeklyRunnerUp(x.w);
				await waitFor(() => x.d.isOnline("nova"), "device sees NOVA again");
			},
		},
		{
			what: "the quota is short",
			reason: /quota/i,
			down: (x) => use(x, 0.95, false),
			up: (x) => use(x, 0.1, true),
		},
	];
	for (const { what, reason, down, up } of misses)
		test(`${what} when the time comes: no session that week and the page shows why; once it is over nothing is caught up, the next run is a week later and does run [FOX-261 AC6] [FOX-261 AC7]`, async () => {
			const x = await weeklyWorld();
			const at = weeklySoon(x.w);
			await weeklySet(x.page, at, ["fox"]);
			await down(x);
			weeklyPass(x.w, at);
			await weeklyRowAt(x.page, "fox", at);
			await weeklyRowIs(x.page, "fox", /skipped|did not run/i);
			await weeklyRowIs(x.page, "fox", reason);
			const row = weeklyRow(await weeklyOpen(x.page), "fox");
			assert.equal(
				await row.locator('a[href^="#/chat/"]').count(),
				0,
				"no chat to link to",
			);
			await weeklyNextIs(x.page, at + WK_WEEK);

			await up(x);
			await weeklyNone(x, "fox", [], "back again");
			weeklyPass(x.w, at + WK_DAY);
			await weeklyNone(x, "fox", [], "a day later");
			await weeklyNextIs(x.page, at + WK_WEEK);
			weeklyPass(x.w, at + WK_WEEK);
			await weeklyOpened(x, "fox");
		});

	test("after a check, the repo that got a draft shows the time and links to FOX-N, the one with nothing worth it says so; both link to that check's chat, after a reload too [FOX-261 AC7]", async () => {
		const { x, at, fox, other, id } = await draftWaits();
		await x.page.reload();
		await x.page.locator("nav.tabs").waitFor({ state: "visible", ...SHORT });
		for (const repo of ["fox", "win-app"]) await weeklyRowAt(x.page, repo, at);
		await weeklyRowIs(x.page, "win-app", /\bnothing\b/i);
		await weeklyRowIs(x.page, "fox", new RegExp(`\\bFOX-${id}\\b`));
		const s = await weeklyOpen(x.page);
		await weeklyTicketLink(weeklyRow(s, "fox"), id).waitFor(SHORT);
		assert.doesNotMatch(
			(await weeklyRow(s, "fox").allInnerTexts()).join(),
			/\bnothing\b/i,
		);
		assert.equal(
			await weeklyRow(s, "win-app").locator('a[href^="#/tickets/"]').count(),
			0,
			"no ticket on the other",
		);
		for (const [repo, sid] of [
			["fox", fox],
			["win-app", other],
		]) {
			const row = weeklyRow(await weeklyOpen(x.page), repo);
			await weeklyChatLink(row, sid).click(SHORT);
			assert.equal(await chatOpened(x.page), sid, `${repo}'s chat`);
		}
	});
});
