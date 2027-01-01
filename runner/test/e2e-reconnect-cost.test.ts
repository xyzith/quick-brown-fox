import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, before, test } from "node:test";
import { runnerOver } from "./fixtures/half-open.ts";
import {
	HubLink,
	novaOffline,
	PAST_REPO,
	pastCostsIn,
	usedWorld,
} from "./fixtures/past-tickets.ts";
import {
	repoDevice,
	repoReady,
	repoSetup,
	repoTeardown,
	repoTicket,
} from "./fixtures/repo-world.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

before(() => repoSetup("fox-e2e-reconnect-cost-"));
afterEach(repoTeardown);

test("a ticket's session ends a turn while the runner cannot reach the hub: after the reconnect the hub has its larger cost, and the other tickets' as before [FOX-404 AC3]", {
	timeout: 180_000,
}, async () => {
	const { w, past } = await usedWorld({ tickets: 6, sessions: 9 });
	const link = await HubLink.start(w);
	await runnerOver(w, link.http);
	const d = await repoDevice(w);
	await pastCostsIn(w, past);
	const id = await repoReady(w, "Work in progress", PAST_REPO.name);
	const cost = () => repoTicket(w, id).costs?.nova ?? 0;
	const first = await waitFor(cost, "the cost of its first turn", 60_000);
	const sid = repoTicket(w, id).sessions.at(-1) as string;
	const results = async () =>
		(
			await readFile(
				join(w.paths.stateDir, "sessions", sid, "out.jsonl"),
				"utf8",
			)
		).split('"type":"result"').length - 1;
	const turns = await results();
	const others = () => [...past.keys()].map((n) => [n, repoTicket(w, n).costs]);
	const before = others();

	const sent = await d.command(
		"session.send",
		{ sessionId: sid, text: "SLEEP 4000\nCOST 2.5" },
		undefined,
		"nova",
	);
	assert.equal(sent.ok, true, sent.error ?? "");
	link.down();
	await novaOffline(w);
	assert.equal(await results(), turns, "the turn still runs");
	await waitFor(async () => (await results()) > turns, "the turn ends");
	await sleep(1000);
	assert.equal(w.relay.runnerState("nova").online, false);
	assert.ok(Math.abs(cost() - first) < 0.01, "the hub knows nothing of it");

	link.up();
	await waitFor(
		() => Math.abs(cost() - (first + 2.5)) < 0.01,
		`the ticket costs $${first + 2.5}`,
		60_000,
	).catch((e: Error) => assert.fail(`${e.message}, it is at $${cost()}`));
	// The reports of the other tickets go out in the same round.
	await sleep(3000);
	assert.deepEqual(others(), before);
});
