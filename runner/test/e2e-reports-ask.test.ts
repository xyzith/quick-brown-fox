/**
 * FOX-419: the limits an Ask session's claude process (the fake one) really
 * got, and the agent that cannot be held to them.
 */
import assert from "node:assert/strict";
import { afterEach, before, test } from "node:test";
import { listedOn } from "./fixtures/cancel-cleanup.ts";
import {
	finishDevice,
	finishHolds,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { grokAgent, grokHome, grokRunner, grokRuns } from "./fixtures/grok.ts";
import { turnOver } from "./fixtures/idle-close.ts";
import {
	REPORTS_STEP,
	reportsAssertLimited,
	reportsCreate,
	reportsFolder,
	reportsHubOption,
	reportsInits,
} from "./fixtures/reports.ts";
import { waitFor } from "./fixtures/util.ts";

before(async () => {
	await finishSetup("fox-e2e-reports-ask-");
});
afterEach(finishTeardown);

test("an Ask session's claude has web lookup and asking the owner only, at its start and when a message resumes it [FOX-419 AC9]", async () => {
	const w = await finishWorld({ hub: reportsHubOption(await reportsFolder()) });
	await finishRunner(w, "nova");
	const d = await finishDevice(w);
	const made = await reportsCreate(d, "What is mulch?");
	assert.equal(made.ok, true, `refused: ${made.error}`);
	const { sessionId } = made.result as { sessionId: string };
	await turnOver(w, d, sessionId);
	const [start] = await reportsInits(w, sessionId);
	assert.equal(start.resumed, false);
	await reportsAssertLimited(w, start, "at its start");

	await waitFor(
		async () => (await d.command("session.close", { sessionId })).ok,
		"its claude closed",
		REPORTS_STEP,
	);
	const sent = await d.command("session.send", {
		sessionId,
		text: "And loam?",
	});
	assert.equal(sent.ok, true, `refused: ${sent.error}`);
	const resumed = await waitFor(
		async () => (await reportsInits(w, sessionId)).find((i) => i.resumed),
		"a message resumes it",
		REPORTS_STEP,
	);
	assert.equal(
		resumed.argv[resumed.argv.indexOf("--resume") + 1],
		sessionId,
		"a new process of the same session",
	);
	await reportsAssertLimited(w, resumed, "when resumed");
});

test("an agent that cannot be limited, Grok, is refused with the reason and no session opens (FOX-419)", async () => {
	const w = await finishWorld({ hub: reportsHubOption(await reportsFolder()) });
	const { d } = await grokRunner(w, "nova");
	const agent = await grokAgent(w, d, "nova");
	const made = await reportsCreate(d, "What is mulch?", agent);
	assert.equal(made.ok, false, "refused");
	assert.match(made.error ?? "", /grok/i);
	assert.match(made.error ?? "", /limit|restrict|only/i);
	await finishHolds(
		async () => (await listedOn(d, "nova")).length === 0,
		"no session opens",
	);
	assert.deepEqual(await grokRuns(grokHome(w, "nova", agent)), []);
});
