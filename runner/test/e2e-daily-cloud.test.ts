/**
 * FOX-278 end to end: the daily test of a repo switched to the Claude
 * cloud. The world (hub, NOVA, Rho, canonical copies, the fake
 * cloud) is fixtures/daily-cloud.ts; each test its own. The Daily tests tab
 * runs in headless Chromium.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, test } from "node:test";
import type { Locator } from "playwright";
import { buildWeb, closeBrowser, webDirs } from "./fixtures/browser.ts";
import {
	type CloudPlan,
	type DailyCloudWorld,
	dailyCloudWorld,
	SESSION_URL,
	TOKEN,
} from "./fixtures/daily-cloud.ts";
import { git, sleep, waitFor } from "./fixtures/util.ts";

const UNIT_TAP = `TAP version 13
ok 1 - adds up
not ok 2 - parses an empty config
  ---
  error: 'expected {}'
  ...
ok 3 - only here # SKIP not here
1..3
# tests 7
# pass 5
# fail 1
# skipped 1
`;
const E2E_TAP = `TAP version 13
ok 1 - hub starts
not ok 2 - the list keeps its order [FOX-70 AC4]
  ---
  error: 'expected 3 rows'
  ...
not ok 3 - the toast says why [FOX-70 AC6]
ok 4 - browser part # SKIP no browser
ok 5 - other part # SKIP no browser
1..5
# tests 11
# pass 7
# fail 2
# skipped 2
`;
/** A complete result with failures in both suites. */
const RESULT = {
	"unit.tap": UNIT_TAP,
	"unit.exit": "1\n",
	"e2e.tap": E2E_TAP,
	"e2e.exit": "1\n",
};
const PASSED = "ok 1 - fine\n1..1\n# pass 1\n# fail 0\n";

let tmp: string;
let web: Awaited<ReturnType<typeof webDirs>>;
let world: DailyCloudWorld | undefined;
let n = 0;

const start = async (
	o: Omit<Parameters<typeof dailyCloudWorld>[0], "dir" | "web">,
) => {
	world = await dailyCloudWorld({ dir: join(tmp, `w${++n}`), web, ...o });
	return world;
};

/** The cloud was asked, and a record of the cloud repo came back. */
async function cloudRecord(w: DailyCloudWorld) {
	await waitFor(() => w.fires.length > 0, "the cloud task is fired");
	return waitFor(
		async () => (await w.records()).find((r) => r.repo === "fox"),
		"the record of the cloud run",
		40_000,
	);
}

/** Exactly one `.daily-cloud` in `box`, linked to the session or, without one, plain text. */
async function saysCloud(box: Locator, url?: string) {
	const mark = box.locator(".daily-cloud");
	assert.equal(await mark.count(), 1);
	assert.equal((await mark.textContent())?.trim(), "Claude cloud");
	assert.equal(
		await mark.evaluate((e) => e.tagName),
		url === undefined ? "SPAN" : "A",
	);
	assert.equal(await mark.getAttribute("href"), url ?? null);
}

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-daily-cloud-"));
	web = await webDirs();
	await buildWeb(web);
});
afterEach(async () => {
	await world?.close();
	world = undefined;
});
after(async () => {
	await closeBrowser();
	await rm(tmp, { recursive: true, force: true });
	await rm(web.distDir, { recursive: true, force: true });
});

test("the chosen NOVA is offline and the repo is switched to the cloud, whose task the Rho has: the Rho fires it once with main's commit and runs no test itself; the tab shows unit's and e2e's passed and failed counts, the failed tests, and Claude cloud linked to the session [FOX-278 AC1]", async () => {
	const w = await start({ plan: { files: RESULT } });
	const main = git(w.up, "rev-parse", "main");
	await w.dailyTime();
	const rec = await cloudRecord(w);

	const [fire] = w.fires;
	assert.equal(fire.method, "POST");
	assert.equal(fire.headers.authorization, `Bearer ${TOKEN}`);
	assert.ok(fire.headers["anthropic-version"]);
	assert.match(String(fire.headers["content-type"]), /^application\/json/);
	assert.equal(fire.repo, "fox");
	assert.ok(
		fire.branch,
		`the agreed three lines: ${JSON.stringify(fire.body)}`,
	);
	assert.equal(fire.commit, main);
	assert.equal(rec.runner, "rho");
	assert.equal(rec.commit, main);
	assert.deepEqual(rec.cloud, { url: SESSION_URL });

	const { page, errors } = await w.page();
	const row = page.locator("fox-daily li.daily-row");
	await row.first().waitFor({ state: "visible" });
	assert.equal(await row.count(), 1);
	const text = (await row.textContent()) ?? "";
	assert.match(text, /unit 5 passed · 1 failed/);
	assert.match(text, /e2e 7 passed · 2 failed/);
	assert.match(text, /3 skipped/);
	assert.deepEqual(await row.locator(".daily-failed li").allInnerTexts(), [
		"parses an empty config",
		"the list keeps its order [FOX-70 AC4]",
		"the toast says why [FOX-70 AC6]",
	]);
	await saysCloud(row, SESSION_URL);
	const status = page.locator("fox-daily details.daily-repo.failed");
	assert.equal(await status.count(), 1);
	await saysCloud(status, SESSION_URL);

	await sleep(1000);
	assert.equal(w.fires.length, 1, "fired once");
	assert.deepEqual(await w.ran(), [], "no test script ran on the Rho");
	assert.deepEqual(errors, []);
});

test("two repos, NOVA chosen and online, one switched to the cloud, whose task the Rho has: the other runs on NOVA as before, that one only in the cloud, once [FOX-278 AC2]", async () => {
	const w = await start({
		plan: { files: RESULT },
		names: ["fox", "other-repo"],
		nova: true,
	});
	await w.dailyTime();
	const other = await waitFor(
		async () => (await w.records()).find((r) => r.repo === "other-repo"),
		"other-repo's record",
		40_000,
	);
	assert.equal(other.runner, "nova");
	assert.equal(other.unit.pass, 1, other.unit.tail);
	assert.equal(other.e2e.pass, 1, other.e2e.tail);
	assert.equal(other.cloud, undefined);

	const fox = await cloudRecord(w);
	assert.equal(fox.runner, "rho");
	assert.deepEqual(fox.cloud, { url: SESSION_URL });
	assert.equal(w.fires[0].commit, git(w.ups.fox, "rev-parse", "main"));

	await sleep(1000);
	assert.equal(w.fires.length, 1, "fired once");
	assert.equal((await w.records()).length, 2, "one record per repo");
	assert.deepEqual(
		(await w.ran()).map((l) => l.split(" ").slice(0, 2).join(" ")),
		["other-repo unit", "other-repo e2e"],
	);
});

const failures: {
	what: string;
	plan: CloudPlan;
	reason: RegExp;
	url?: string;
	timeoutMs?: number;
}[] = [
	{
		what: "the fire is refused",
		plan: {
			status: 429,
			error: { type: "rate_limit_error", message: "Daily routine limit hit" },
		},
		reason: /Daily routine limit hit/,
	},
	{
		what: "the time limit passes with no result branch",
		plan: {},
		reason: /limit|timed out|no result/i,
		url: SESSION_URL,
		timeoutMs: 2000,
	},
	{
		what: "the result lacks e2e.exit though all its tests passed",
		plan: {
			files: { "unit.tap": PASSED, "unit.exit": "0\n", "e2e.tap": PASSED },
		},
		reason: /e2e\.exit|incomplete|not complete/i,
		url: SESSION_URL,
		timeoutMs: 5000,
	},
	{
		what: "the cloud's preparation failed (only setup.log)",
		plan: { files: { "setup.log": "npm ci exited 1: SETUP-MARK\n" } },
		reason: /SETUP-MARK/,
		url: SESSION_URL,
	},
];
for (const f of failures)
	test(`${f.what}: the tab says Did not run with the reason${f.url ? " and the session's link" : ""}, never passed [FOX-278 AC3]`, async () => {
		const w = await start({ plan: f.plan, timeoutMs: f.timeoutMs });
		await w.dailyTime();
		const rec = await cloudRecord(w);
		assert.deepEqual(rec.cloud, f.url ? { url: f.url } : {});
		assert.equal(rec.unit.ok, false);
		assert.equal(rec.e2e.ok, false);

		const { page } = await w.page();
		const status = page.locator("fox-daily details.daily-repo");
		await status.first().waitFor({ state: "visible" });
		assert.equal(await status.count(), 1);
		assert.match((await status.getAttribute("class")) ?? "", /\bnot-run\b/);
		assert.equal(
			await status.locator(".daily-repo-state").textContent(),
			"Did not run",
		);
		await saysCloud(status, f.url);
		// Its name, not the summary's middle: a link may be there.
		await status.locator(".daily-repo-name").click();
		const reason = status.locator("pre.daily-reason").first();
		await reason.waitFor({ state: "visible" });
		assert.match((await reason.textContent()) ?? "", f.reason);
		assert.equal(await page.locator("fox-daily .daily-part.good").count(), 0);

		await sleep(1000);
		assert.equal(w.fires.length, 1, "never fired again");
		assert.equal((await w.records()).length, 1);
		assert.deepEqual(await w.ran(), [], "not run on the Rho instead");
	});

test("once the result is read, this run's branch is gone from the canonical copy and every other branch is where it was [FOX-278 AC4]", async () => {
	const w = await start({ plan: { files: RESULT } });
	const tree = git(w.up, "rev-parse", "main^{tree}");
	for (const b of ["claude/other-work", "claude/daily-other-run", "fox/t1"])
		git(
			w.up,
			"update-ref",
			`refs/heads/${b}`,
			git(w.up, "commit-tree", "-m", b, tree),
		);
	const refs = () => git(w.up, "for-each-ref");
	const was = refs();
	await w.dailyTime();
	const rec = await cloudRecord(w);
	assert.equal(rec.e2e.pass, 7, "the pushed result was read");
	const { branch } = w.fires[0];
	await waitFor(() => !refs().includes(branch), `${branch} deleted`);
	assert.equal(refs(), was);
});

test("the fire's error echoes the token all over a long message: neither the record nor the Rho's log has it or a part of it [FOX-278 AC5]", async () => {
	const w = await start({
		plan: {
			status: 401,
			error: {
				type: "authentication_error",
				// Token after token: wherever the message is cut, it is inside one.
				message: `Bad credentials: Bearer ${`${TOKEN} `.repeat(200)}`,
			},
		},
	});
	await w.dailyTime();
	await cloudRecord(w);
	assert.equal(w.fires[0].headers.authorization, `Bearer ${TOKEN}`);
	await waitFor(
		() => w.log.some((l) => /daily test of fox/.test(l)),
		"the Rho logged the run",
	);
	const seen = `${JSON.stringify(await w.records())}\n${w.log.join("\n")}`;
	assert.match(seen, /401|authentication_error|Bad credentials/);
	for (let i = 0; i + 8 <= TOKEN.length; i++)
		assert.ok(
			!seen.includes(TOKEN.slice(i, i + 8)),
			`part of the token (from ${i}) in: ${seen.slice(0, 2000)}`,
		);
});
