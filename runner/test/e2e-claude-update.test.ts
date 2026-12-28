/**
 * FOX-223 end to end: each runner keeps its own claude CLI up to date (`claude
 * update` at start and every 24 h) and its card shows the CLI's version. The
 * world is fixtures/finish-world.ts (only NOVA is started), its claude
 * fixtures/update-claude.mjs. Runner options claudeUpdateIntervalMs and
 * claudeUpdateTimeoutMs shorten the 24 hours and the 5 minutes.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import { after, afterEach, before, describe, mock, test } from "node:test";
import { controlSocket } from "../src/paths.ts";
import { agentCard, agentPage, agentWriteLogin } from "./fixtures/agents.ts";
import {
	type AdminPage,
	closeBrowser,
	runnerDetails,
} from "./fixtures/browser.ts";
import { processAlive } from "./fixtures/cancel-cleanup.ts";
import { claudeUpdates } from "./fixtures/claude-update.ts";
import {
	type FinishWorld,
	finishReady,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

const DAY = 86_400_000;
type Updates = Awaited<ReturnType<typeof claudeUpdates>>;

let page: AdminPage | undefined;
let updates: Updates | undefined;

/** A world whose NOVA claude is `o`'s, logged in under a config dir of its own. */
async function updateWorld(o: Parameters<typeof claudeUpdates>[1]) {
	const w = await finishWorld();
	const u = await claudeUpdates(join(w.dir, "cli"), o);
	updates = u;
	const claudeConfigDir = join(w.dir, "nova-claude");
	await agentWriteLogin(claudeConfigDir, {
		account: "00000000-0000-4000-8000-0000000000d1",
	});
	return { w, u, options: { claude: u.claude, claudeConfigDir } };
}

/** Resolves to the runs once `n` updates have started. */
const started = (u: Updates, n: number) =>
	waitFor(async () => {
		const runs = await u.runs();
		return runs.length >= n && runs;
	}, `claude update run ${n}`);

/** The log lines about `claude update`. */
const updateLog = (w: FinishWorld) =>
	w.logs.nova.filter((l) => /claude update/i.test(l));

before(() => finishSetup("fox-e2e-claude-update-", { web: true }));
afterEach(async () => {
	mock.timers.reset();
	await page?.context.close();
	page = undefined;
	await finishTeardown();
	for (const r of (await updates?.runs()) ?? [])
		if (processAlive(r.pid)) process.kill(r.pid, "SIGKILL");
	updates = undefined;
});
after(closeBrowser);

describe("the runner keeps its claude CLI up to date (FOX-223)", () => {
	test("a starting runner runs `claude update` exactly once, with its own CLAUDE_CONFIG_DIR, and logs the result [FOX-223 AC1]", async () => {
		const { w, u, options } = await updateWorld({
			version: "9.8.1",
			next: "9.8.2",
		});
		await finishRunner(w, "nova", options);
		await started(u, 1);
		await waitFor(
			() => updateLog(w).some((l) => l.includes("9.8.2")),
			"the update's result (the new version) in the log",
		);
		// Self-checks go on every 150ms; none of them updates again.
		await sleep(1000);
		const runs = await u.runs();
		assert.equal(runs.length, 1, "one update");
		assert.equal(runs[0]?.configDir, options.claudeConfigDir);
	});

	test("by default the next `claude update` is 24 hours after the last, not before [FOX-223 AC2]", async () => {
		const { w, u, options } = await updateWorld({ version: "9.8.1" });
		// Only the runner's own setInterval timers: the hub's are running already.
		mock.timers.enable({ apis: ["setInterval"] });
		await finishRunner(w, "nova", {
			...options,
			// Nothing else of the runner need fire in the skipped day.
			selfCheckIntervalMs: 10 * DAY,
			quotaRerunMs: 10 * DAY,
			testWakeMs: 10 * DAY,
		});
		await started(u, 1);
		await waitFor(() => updateLog(w).length > 0, "the first update logged");
		mock.timers.tick(DAY - 60_000);
		await sleep(1000);
		assert.equal((await u.runs()).length, 1, "none within 24 hours");
		mock.timers.tick(60_000);
		await started(u, 2);
		await sleep(500);
		assert.equal((await u.runs()).length, 2, "one more after 24 hours");
	});

	for (const [mode, what] of [
		["fail", "a failing"],
		["hang", "a hung (killed at the timeout)"],
	] as const)
		test(`${what} \`claude update\` is only logged: the runner still takes a ticket and tries again one period later [FOX-223 AC3]`, async () => {
			const { w, u, options } = await updateWorld({ version: "9.8.1", mode });
			const period = 6000;
			await finishRunner(w, "nova", {
				...options,
				claudeUpdateIntervalMs: period,
				claudeUpdateTimeoutMs: 1000,
			});
			const [first] = await started(u, 1);
			assert.ok(first);
			await waitFor(() => updateLog(w).length > 0, "the failure logged");
			await waitFor(
				() => !processAlive(first.pid),
				"the update's process is gone",
			);
			const id = await finishReady(w, "一張普通的工單");
			await waitFor(() => {
				const t = finishTicket(w, id);
				return t.status === "running" && t.sessions.length > 0;
			}, "the ticket runs");
			const second = (await started(u, 2))[1];
			assert.ok(second);
			// Process start-up time varies, hence the slack.
			assert.ok(
				second.ms - first.ms > period - 1500,
				`no early retry: ${second.ms - first.ms}ms after the first`,
			);
		});

	test("the runner's card shows its claude CLI version, and the new one after an update without a reload [FOX-223 AC4]", async () => {
		const { w, u, options } = await updateWorld({ version: "9.8.1" });
		await finishRunner(w, "nova", { ...options, claudeUpdateIntervalMs: 2000 });
		page = await agentPage(w.http, controlSocket(w.paths.nova));
		const card = await agentCard(page.page, "nova");
		// On the card's face or in its Details: either is fine.
		await runnerDetails(card);
		const shown = (version: string) =>
			card.getByText(version).filter({ visible: true });
		await shown("9.8.1").first().waitFor({ timeout: 10_000 });
		await u.release("9.8.2");
		await shown("9.8.2").first().waitFor({ timeout: 10_000 });
		assert.equal(await shown("9.8.1").count(), 0, "the old one is gone");
	});
});
