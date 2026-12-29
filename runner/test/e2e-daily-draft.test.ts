/**
 * FOX-245 end to end: 「Make draft」 on a repo's status row in the Daily
 * tests tab. A row whose newest daily record failed (or did not run) has the
 * button; pressing it opens a planner session in that repo with the
 * record's data in its first message; the page stays on the tab (FOX-295) and
 * the row links to that chat, to the draft once the planner made one, and has
 * the button again when the planner closed without a draft.
 *
 * Each test its own hub, NOVA runner (fake claude, auto-start off) and two
 * listed repos (`repo-world.ts`), records seeded through the hub's
 * DailyStore, a DeviceClient and a paired page in headless Chromium. Fake
 * claude runs no commands: the planner's `ticket draft create` is run here
 * with the env of its init line (`runnerCli`).
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { type DailyPart, dateTimeText } from "@fox/shared";
import type { Locator, Page } from "playwright";
import type { DeviceClient } from "../src/devtools/device.ts";
import { closeBrowser } from "./fixtures/browser.ts";
import { cliDraftId } from "./fixtures/concept-goals.ts";
import { chatOpened, conceptSession } from "./fixtures/concepts.ts";
import { sessionListed } from "./fixtures/idle-close.ts";
import {
	type RepoWorld,
	repoAdded,
	repoDevice,
	repoPage,
	repoRunner,
	repoSetup,
	repoTeardown,
	repoTicket,
	repoWorld,
} from "./fixtures/repo-world.ts";
import { button, plannerLinked } from "./fixtures/tickets-ui.ts";
import { runnerCli, waitFor } from "./fixtures/util.ts";

const DEMO = { name: "demo-app", path: "work/demo-app" };
const OTHER = { name: "other-app", path: "work/other-app" };
const STEP = 10_000;
const SHORT = { timeout: STEP };
const HOUR = 3600_000;

const COMMIT = "c0ffee12".repeat(5);
/** Names without the words unit / e2e: the message has to say the suite. */
const UNIT_NAME = "parses an empty lamp config";
const E2E_NAME = "the page lists every lamp";
const UNIT_TAIL = "UNIT-TAIL-FIRST expected 3\nUNIT-TAIL-LAST got 4";
const E2E_TAIL = "E2E-TAIL-FIRST waiting for lamps\nE2E-TAIL-LAST timed out";

const passed = (pass = 5): DailyPart => ({
	pass,
	fail: 0,
	skip: 0,
	ok: true,
	failed: [],
	tail: "",
});
const failing = (name: string, pass: number, tail: string): DailyPart => ({
	...passed(pass),
	fail: 1,
	ok: false,
	failed: [name],
	tail,
});
/** A suite that never got going: no counts, the reason as its tail. */
const notRun = (tail: string): DailyPart => ({
	...passed(0),
	ok: false,
	tail,
});

interface World {
	w: RepoWorld;
	d: DeviceClient;
	page: Page;
}

before(async () => {
	await repoSetup("fox-e2e-daily-draft-", { web: true });
});
afterEach(repoTeardown);
after(closeBrowser);

/** A world with both repos listed, the page paired. */
async function world(): Promise<World> {
	const w = await repoWorld({ clone: [DEMO.path, OTHER.path] });
	for (const r of [DEMO, OTHER]) await repoAdded(w, { ...r, url: w.up });
	await writeFile(
		join(w.paths.stateDir, "settings.json"),
		JSON.stringify({ autoStart: false }),
		{ mode: 0o600 },
	);
	await repoRunner(w);
	const d = await repoDevice(w);
	await waitFor(() => d.isOnline("nova"), "device sees the runner");
	return { w, d, page: await repoPage(w) };
}

/** A record of `repo` from NOVA, two hours ago. */
const record = (
	w: RepoWorld,
	repo: string,
	r: { unit?: DailyPart; e2e?: DailyPart; commit?: string; skipped?: string },
) =>
	w.daily.add(
		{
			repo,
			commit: COMMIT,
			at: new Date(Date.now() - 2 * HOUR).toISOString(),
			unit: passed(),
			e2e: passed(),
			...r,
		},
		"nova",
	);

/** demo-app's newest record: one failure in each suite. */
const bothFailed = (w: RepoWorld) =>
	record(w, DEMO.name, {
		unit: failing(UNIT_NAME, 41, UNIT_TAIL),
		e2e: failing(E2E_NAME, 17, E2E_TAIL),
	});

/** The Daily tests tab, (re)loaded by a click on it. */
async function dailyTab(page: Page) {
	await page
		.locator("nav.tabs")
		.getByRole("button", { name: "Daily tests" })
		.click(SHORT);
	await page.locator("fox-daily").waitFor({ state: "visible", ...SHORT });
}

/** The status row of `repo`, opened. */
async function openRow(page: Page, repo: string): Promise<Locator> {
	const row = page.locator("fox-daily details.daily-repo").filter({
		has: page.locator(".daily-repo-name", {
			hasText: new RegExp(`^\\s*${repo}\\s*$`),
		}),
	});
	await row.waitFor({ state: "visible", ...SHORT });
	// A reload of the tab replaces the row: look again after each click.
	await waitFor(
		async () => {
			if (await row.evaluate((e) => (e as HTMLDetailsElement).open))
				return true;
			await row.locator("summary").first().click(SHORT);
			return false;
		},
		`${repo}'s row open`,
		STEP,
	);
	return row;
}

const makeDraft = (row: Locator) => button(row, "Make draft");
const chatLink = (row: Locator, sid: string) =>
	row.locator(`a[href="#/chat/${sid}"]`);
const chatLinks = (row: Locator) => row.locator('a[href^="#/chat/"]');

/** `repo`'s row shows the button. */
async function hasButton(row: Locator, repo: string) {
	await makeDraft(row)
		.waitFor({ state: "visible", timeout: 5000 })
		.catch((e: Error) => {
			throw new Error(`no Make draft button on ${repo}'s row: ${e.message}`);
		});
	assert.equal(await makeDraft(row).count(), 1, "one button");
}

/** The owner presses Make draft on `repo`'s row; the planner the row then links to. */
async function press({ w, page }: World, repo: string) {
	await dailyTab(page);
	const row = await openRow(page, repo);
	await hasButton(row, repo);
	await makeDraft(row).click(SHORT);
	return conceptSession(w, await plannerLinked(row));
}

/** session.close, retried while the planner's turn still runs. */
const close = (d: DeviceClient, sessionId: string) =>
	waitFor(
		async () => (await d.command("session.close", { sessionId })).ok,
		`close ${sessionId}`,
		STEP,
	);

/** `name` is in `text`, and the last suite named up to the end of its line is `suite`. */
function markedAs(text: string, name: string, suite: "unit" | "e2e") {
	const at = text.indexOf(name);
	assert.ok(at >= 0, `the failed test "${name}" in: ${text}`);
	const eol = text.indexOf("\n", at);
	const upTo = text.slice(0, eol < 0 ? undefined : eol);
	const last = [...upTo.matchAll(/\b(unit|e2e)\b/gi)].at(-1)?.[1];
	assert.equal(
		last?.toLowerCase(),
		suite,
		`"${name}" marked ${suite}: ${text}`,
	);
}

/** The message calls what it brings reference material, not the owner's instructions. */
function saysReference(text: string) {
	assert.match(text, /\breference\b/i);
	assert.match(text, /\bnot\b[^.\n]{0,60}\binstructions?\b/i);
}

describe("Make draft on a failed daily test (FOX-245)", () => {
	test("demo-app's newest daily test failed, other-app's all passed: with both rows open only demo-app's has the Make draft button [FOX-245 AC1]", async () => {
		const { w, page } = await world();
		// Only the newest record of a repo counts.
		record(w, OTHER.name, { unit: failing("an old failure", 3, "old") });
		record(w, OTHER.name, {});
		bothFailed(w);
		await dailyTab(page);
		const failed = await openRow(page, DEMO.name);
		const allPassed = await openRow(page, OTHER.name);
		await hasButton(failed, DEMO.name);
		await allPassed.getByText("Every test passed.").waitFor(SHORT);
		assert.equal(await makeDraft(allPassed).count(), 0, "none on a pass");
	});

	test("a failure in only one of the suites gives the button too, unit or e2e [FOX-245 AC1]", async () => {
		const { w, page } = await world();
		record(w, DEMO.name, { unit: failing(UNIT_NAME, 41, UNIT_TAIL) });
		record(w, OTHER.name, { e2e: failing(E2E_NAME, 17, E2E_TAIL) });
		await dailyTab(page);
		for (const { name } of [DEMO, OTHER])
			await hasButton(await openRow(page, name), name);
	});

	test("pressing Make draft opens a planner in that repo and links to its chat; its first message has the repo, commit, time, runner, counts, both failed tests with their suite and both output tails, as reference data [FOX-245 AC2]", async () => {
		const x = await world();
		const rec = bothFailed(x.w);
		const p = await press(x, DEMO.name);

		const info = await sessionListed(x.d, "nova", p.sid);
		assert.equal(info?.planner, true, "a planner session");
		assert.ok(
			p.argv.includes(join(x.w.home, DEMO.path)),
			`it reads ${DEMO.name}'s clone: ${p.argv.join(" ")}`,
		);
		// The link opens its chat, the first message in it.
		await chatLink(await openRow(x.page, DEMO.name), p.sid).click(SHORT);
		await x.page
			.locator("fox-chat section.pane.chat")
			.getByText(UNIT_NAME)
			.first()
			.waitFor(SHORT);

		const { first } = p;
		assert.ok(first.includes(DEMO.name), `the repo in: ${first}`);
		assert.ok(first.includes(COMMIT), `the commit in: ${first}`);
		assert.ok(
			[rec.at, dateTimeText(rec.at)].some((t) => first.includes(t)),
			`when it ran (${rec.at}) in: ${first}`,
		);
		assert.match(first, /\bNOVA\b/, "the runner's name");
		// Passed and failed of each suite, in either order.
		assert.match(first, /\b41\b\D{1,30}\b1\b|\b1\b\D{1,30}\b41\b/);
		assert.match(first, /\b17\b\D{1,30}\b1\b|\b1\b\D{1,30}\b17\b/);
		markedAs(first, UNIT_NAME, "unit");
		markedAs(first, E2E_NAME, "e2e");
		for (const line of [...UNIT_TAIL.split("\n"), ...E2E_TAIL.split("\n")])
			assert.ok(first.includes(line), `the tail's "${line}" in: ${first}`);
		saysReference(first);
		// What it is asked for: a bug draft, flaky tests told apart.
		assert.match(first, /\bbug\b/i);
		assert.match(first, /\bdraft\b/i);
		assert.match(first, /\b(flaky|intermittent)\b/i);
	});

	test("after Make draft, a page reload and back on the Daily tests tab: the row has no button but a link to the planner's chat [FOX-245 AC3]", async () => {
		const x = await world();
		bothFailed(x.w);
		const p = await press(x, DEMO.name);
		await x.page.reload();
		await dailyTab(x.page);
		const row = await openRow(x.page, DEMO.name);
		await chatLink(row, p.sid).waitFor({ state: "visible", ...SHORT });
		assert.equal(await makeDraft(row).count(), 0, "no button");
		// The link does open that chat.
		await chatLink(row, p.sid).click(SHORT);
		assert.equal(await chatOpened(x.page), p.sid);
	});

	test("the planner made a draft FOX-N: the row links to FOX-N, with no button and no chat link, also after a reload and once the planner is closed; the draft is not approved [FOX-245 AC4]", async () => {
		const x = await world();
		bothFailed(x.w);
		const p = await press(x, DEMO.name);
		const r = await runnerCli(p.env, [
			...["ticket", "draft", "create", "--title", "Fix the lamp list"],
			...["--story", "As the owner I want the lamp tests to pass."],
			...["--criterion", "Given the lamps, When tested, Then all pass"],
		]);
		const id = cliDraftId(r);
		assert.equal(repoTicket(x.w, id).repo, DEMO.name, "in that repo");

		const linksToDraft = async () => {
			await dailyTab(x.page);
			const row = await openRow(x.page, DEMO.name);
			const link = row.locator(`a[href="#/tickets/FOX-${id}"]`);
			await link.waitFor({ state: "visible", ...SHORT });
			assert.match(
				(await link.textContent()) ?? "",
				new RegExp(`\\bFOX-${id}\\b`),
			);
			assert.equal(await makeDraft(row).count(), 0, "no button");
			assert.equal(await chatLinks(row).count(), 0, "no chat link");
		};
		await linksToDraft();
		await close(x.d, p.sid);
		await x.page.reload();
		await linksToDraft();
		assert.equal(repoTicket(x.w, id).status, "draft", "left to the owner");
	});

	test("the planner closed without a draft: the row has the Make draft button again, and pressing it opens a second planner the row then links to [FOX-245 AC5]", async () => {
		const x = await world();
		bothFailed(x.w);
		const p = await press(x, DEMO.name);
		await dailyTab(x.page);
		const row = await openRow(x.page, DEMO.name);
		await chatLink(row, p.sid).waitFor({ state: "visible", ...SHORT });
		await close(x.d, p.sid);
		// The hub hears of the close a moment later: look at the tab again.
		await waitFor(
			async () => {
				await dailyTab(x.page);
				return (await makeDraft(row).count()) === 1;
			},
			"the Make draft button is back",
			STEP,
		);
		assert.equal(await chatLinks(row).count(), 0, "no link to the closed one");

		const again = await press(x, DEMO.name);
		assert.notEqual(again.sid, p.sid, "a new session");
		assert.equal((await sessionListed(x.d, "nova", again.sid))?.planner, true);
		assert.ok(again.first.includes(COMMIT), again.first);
		markedAs(again.first, UNIT_NAME, "unit");
		await dailyTab(x.page);
		await openRow(x.page, DEMO.name);
		await chatLink(row, again.sid).waitFor({ state: "visible", ...SHORT });
		assert.equal(await makeDraft(row).count(), 0, "no button");
	});

	test("demo-app did not run (setup failed), other-app was skipped as its runner does not handle it: only demo-app's row has the button, and the planner's first message has why it did not run [FOX-245 AC6]", async () => {
		const x = await world();
		const reason = "worktree setup failed: npm ci exited 1 (REASON-MARK)";
		const skipped = "NOVA does not handle this repo";
		record(x.w, DEMO.name, { unit: notRun(reason), e2e: notRun(reason) });
		record(x.w, OTHER.name, { commit: "", skipped });
		await dailyTab(x.page);
		const failed = await openRow(x.page, DEMO.name);
		const passedOver = await openRow(x.page, OTHER.name);
		await passedOver.getByText(skipped).waitFor(SHORT);
		await hasButton(failed, DEMO.name);
		assert.equal(await makeDraft(passedOver).count(), 0, "none on a skip");

		const p = await press(x, DEMO.name);
		assert.equal((await sessionListed(x.d, "nova", p.sid))?.planner, true);
		assert.ok(p.first.includes(reason), `why it did not run: ${p.first}`);
		assert.ok(p.first.includes(COMMIT), `the commit in: ${p.first}`);
		saysReference(p.first);
	});
});
