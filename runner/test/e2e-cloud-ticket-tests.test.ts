/**
 * FOX-322 end to end: a ticket session's `ticket test e2e` in the Claude
 * cloud. One world for the file (fixtures/cloud-tests.ts, which also holds
 * the assumed interfaces); each test its own ticket. NOVA runs the sessions
 * and is free to take e2e; only the Rho has the cloud task.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
	generateSigningKey,
	signAuthorization,
	type Ticket,
} from "@fox/shared";
import { buildWeb, closeBrowser, webDirs } from "./fixtures/browser.ts";
import {
	type CloudAnswer,
	type CloudTestsWorld,
	cloudTestsWorld,
	E2E_FILES,
	e2eResult,
} from "./fixtures/cloud-tests.ts";
import { SESSION_URL, TOKEN } from "./fixtures/daily-cloud.ts";
import { openTicket, ticketDetail } from "./fixtures/tickets-ui.ts";
import { tamperTicket } from "./fixtures/util.ts";

const [FILE] = E2E_FILES;
const E2E = ["test", "e2e", "--file", FILE];

let tmp: string;
let web: Awaited<ReturnType<typeof webDirs>>;
let made: Promise<CloudTestsWorld> | undefined;

/** The file's world, `cloud` switched on and `local` off. */
async function start() {
	made ??= cloudTestsWorld({
		dir: join(tmp, "w"),
		web,
		repos: [{ name: "cloud" }, { name: "local" }],
		timeoutMs: 6000,
	});
	const w = await made;
	await w.setCloud("cloud", true);
	await w.setCloud("local", false);
	return w;
}

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-cloud-ticket-tests-"));
	web = await webDirs();
	await buildWeb(web);
});
after(async () => {
	await (await made?.catch(() => undefined))?.close();
	await closeBrowser();
	await rm(tmp, { recursive: true, force: true });
	await rm(web.distDir, { recursive: true, force: true });
});

test("the repo is switched on and NOVA is free: the cloud gets the session's snapshot and its one file, no runner tests, the session has the counts and the ticket says Claude cloud [FOX-322 AC3]", async () => {
	const w = await start();
	const s = await w.ticketSession("cloud", "ac3-snapshot");
	w.cloudDoes.answer = () => ({ files: e2eResult(3, 1) });
	const before = w.fires.length;
	const r = await s.cli(...E2E);
	assert.equal(r.json?.pass, 3, r.text);
	assert.equal(r.json?.fail, 1, r.text);

	const fires = w.fires.slice(before);
	assert.equal(fires.length, 1, "one trigger");
	assert.equal(fires[0].repo, "cloud", fires[0].text);
	assert.equal(fires[0].snapshot, "ac3-snapshot", "the worktree as it was");
	assert.deepEqual(fires[0].files, [FILE]);
	assert.match(fires[0].branch, /^claude\/test-/);
	assert.deepEqual(await w.ran("cloud"), [], "no runner ran a test");

	const { page } = await w.page();
	await openTicket(page, s.id);
	const card = ticketDetail(page).locator(".card-tests");
	assert.match((await card.textContent()) ?? "", /3 passed \/ 1 failed/);
	const mark = card.getByRole("link", { name: "Claude cloud" });
	assert.equal(await mark.getAttribute("href"), SESSION_URL);
});

test("the repo is not switched on: its e2e runs on a runner and nothing is triggered, until the owner turns the switch on [FOX-322 AC4]", async () => {
	const w = await start();
	const s = await w.ticketSession("local", "ac4-snapshot");
	w.cloudDoes.answer = () => ({ files: e2eResult(5, 0) });
	const before = w.fires.length;
	const r = await s.cli(...E2E);
	assert.equal(r.json?.pass, 1, r.text);
	assert.deepEqual(await w.ran("local"), [`local e2e ac4-snapshot ${FILE}`]);
	assert.equal(w.fires.length, before, "no trigger");

	await w.setCloud("local", true);
	const again = await s.cli(...E2E);
	assert.equal(again.json?.pass, 5, again.text);
	assert.equal(w.fires.length, before + 1, "the same command, now triggered");
});

test("the job's grant is a stranger's, or the owner's for another ticket: the runner refuses it and nothing is triggered; with the owner's own it is [FOX-322 AC5]", async () => {
	const w = await start();
	const s = await w.ticketSession("cloud", "ac5-snapshot");
	w.cloudDoes.answer = () => ({ files: e2eResult(2, 0) });
	const own = s.ticket().authorization;
	const other = w.tickets.create(
		{ title: "other", repo: "cloud", story: "Other.", acceptance: ["do it"] },
		"user",
	).id;
	const put = (a: Ticket["authorization"]) =>
		tamperTicket(w.db, s.id, (t) => {
			t.authorization = a;
		});
	const before = w.fires.length;
	for (const [what, reason, grant] of [
		[
			"a stranger's",
			/not signed by a paired device/,
			await signAuthorization(await generateSigningKey(), s.ticket()),
		],
		[
			"another ticket's",
			/signed for another ticket/,
			await signAuthorization(w.deviceKey, w.tickets.get(other) as Ticket),
		],
	] as const) {
		put(grant);
		const r = await s.cli(...E2E);
		assert.notEqual(r.code, 0, `${what}: ${r.text}`);
		assert.match(r.text, reason, what);
		assert.equal(r.json?.pass, undefined, `${what}: no counts`);
		assert.equal(w.fires.length, before, `${what}: no trigger`);
	}
	put(own);
	const good = await s.cli(...E2E);
	assert.equal(good.json?.pass, 2, good.text);
	assert.equal(w.fires.length, before + 1);
});

test("the trigger is refused, or no complete result comes in time: the session gets the reason, nothing counts as passed, and neither it nor the runner's log has the token [FOX-322 AC6]", async () => {
	const w = await start();
	const s = await w.ticketSession("cloud", "ac6-snapshot");
	const passed = e2eResult(1, 0, [`ok 1 - does it [FOX-${s.id} AC1]`]);
	const cases: [string, CloudAnswer, RegExp][] = [
		[
			"over the hourly limit",
			{ status: 429, message: `30 starts an hour, not for ${TOKEN}` },
			/30 starts an hour/,
		],
		["no result", {}, /time limit/i],
		[
			"no exit code",
			{ files: { "e2e.tap": passed["e2e.tap"] } },
			/incomplete.*e2e\.exit/i,
		],
	];
	for (const [what, answer, reason] of cases) {
		w.cloudDoes.answer = () => answer;
		const before = w.fires.length;
		const r = await s.cli(...E2E);
		assert.equal(w.fires.length, before + 1, `${what}: triggered: ${r.text}`);
		assert.notEqual(r.code, 0, `${what}: ${r.text}`);
		assert.match(r.text, reason, what);
		assert.ok(!r.text.includes(TOKEN), `${what}: no token`);
		assert.notEqual(s.ticket().tests.e2e?.ok, true, what);
		assert.notEqual(s.ticket().acceptance[0].e2e, "passing", what);
	}
	assert.ok(w.log.length > 0, "the Rho logs");
	assert.ok(!w.log.join("\n").includes(TOKEN), "no token in its log");

	// The same result, complete, does count.
	w.cloudDoes.answer = () => ({ files: passed });
	const good = await s.cli(...E2E);
	assert.equal(good.json?.pass, 1, good.text);
	assert.equal(s.ticket().acceptance[0].e2e, "passing");
});
