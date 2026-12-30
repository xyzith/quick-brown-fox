/**
 * FOX-319: a chat the owner allowed to draft tickets, and a planner, record
 * manual steps (`ticket manual N …`) only on the tickets they created. Each
 * test its own hub, runner (fake claude) and device (`repo-world.ts`). Fake
 * claude runs no commands: what the session's Bash would run is run here with
 * the env from its init line (`runnerCli`).
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, before, describe, test } from "node:test";
import type { DeviceClient } from "../src/devtools/device.ts";
import { editInit, editSession, editTurnsEnded } from "./fixtures/edit-ask.ts";
import { stepsOf } from "./fixtures/manual-steps.ts";
import { autoStart } from "./fixtures/reassign.ts";
import {
	type RepoWorld,
	repoAdded,
	repoDevice,
	repoRunner,
	repoSetup,
	repoTeardown,
	repoTicket,
	repoWorld,
} from "./fixtures/repo-world.ts";
import { runnerCli } from "./fixtures/util.ts";

const APP = { name: "demo-app", path: "work/demo-app" };

type Env = Record<string, string>;
interface Drafting {
	sid: string;
	env: Env;
}

before(async () => {
	await repoSetup("fox-e2e-draft-manual-");
});
afterEach(repoTeardown);

/** One listed repo with a clone, the runner with auto-start off and the device. */
async function draftWorld() {
	const w = await repoWorld({ clone: [APP.path] });
	await repoAdded(w, { ...APP, url: w.up });
	await repoRunner(w);
	const d = await repoDevice(w);
	await autoStart(w, d, "nova", false);
	return { w, d, clone: join(w.home, APP.path) };
}

/** An ordinary chat after the owner's signed Allow tickets. */
async function allowedChat(d: DeviceClient, cwd: string): Promise<Drafting> {
	const sid = await editSession(d, { cwd, prompt: "talk" });
	const ack = await d.command(
		"session.allowTickets",
		{ sessionId: sid },
		30_000,
		"nova",
	);
	assert.equal(ack.ok, true, ack.error ?? "");
	await editTurnsEnded(d, sid, 2);
	return { sid, env: (await editInit(d, sid)).foxEnv };
}

async function planner(d: DeviceClient, cwd: string): Promise<Drafting> {
	const sid = await editSession(d, { cwd, prompt: "talk", planner: true });
	return { sid, env: (await editInit(d, sid)).foxEnv };
}

/** A draft created by `s` through its own CLI; its id. */
async function draft(s: Drafting, title: string) {
	const r = await runnerCli(s.env, [
		...["ticket", "draft", "create", "--title", title],
		...["--story", "As the owner I want a lamp so that the hall is lit."],
		...["--criterion", "Given dusk, When it is dark, Then the lamp is on"],
	]);
	assert.equal(r.code, 0, r.stderr);
	return (JSON.parse(r.stdout) as { id: number }).id;
}

const manual = (s: Drafting, id: number, title: string) =>
	runnerCli(s.env, [
		...["ticket", "manual", String(id), "--title", title],
		...["--note", `how to: ${title}`],
	]);

/**
 * `s` records a step on its own draft (so the command is open to it), then
 * is refused on each of `others` because they are not its own.
 */
async function refusedOnOthers(w: RepoWorld, s: Drafting, others: number[]) {
	const own = await draft(s, "Own draft");
	const ok = await manual(s, own, "own step");
	assert.equal(ok.code, 0, ok.stderr);
	assert.equal(stepsOf(repoTicket(w, own)).length, 1);
	for (const id of others) {
		const was = { t: repoTicket(w, id), events: w.tickets.events(id) };
		const r = await manual(s, id, "foreign step");
		assert.notEqual(r.code, 0, `refused on ticket ${id}`);
		assert.match(
			r.stderr,
			/not (created|opened|made) by|\bown\b|(another|other) session/i,
			"says the ticket is not the session's own",
		);
		assert.match(r.stderr, new RegExp(`\\b${id}\\b`), "names the ticket");
		assert.doesNotMatch(
			r.stderr,
			/may only create and update|usage/i,
			"not a refusal of the command altogether",
		);
		assert.deepEqual(
			{ t: repoTicket(w, id), events: w.tickets.events(id) },
			was,
			"the ticket and its manual steps are unchanged",
		);
	}
	assert.equal(stepsOf(repoTicket(w, own)).length, 1);
}

/** A ticket the owner made, with a manual step on it already. */
function ownersTicket(w: RepoWorld) {
	const { id } = w.tickets.create(
		{
			title: "Owner's ticket",
			repo: APP.name,
			story: "s",
			acceptance: ["Given a, When b, Then c"],
		},
		"user",
	);
	w.tickets.addManualStep(
		id,
		{ title: "kept", note: "n", when: "before" },
		"user",
	);
	return id;
}

describe("manual steps recorded by the session that drafted the ticket (FOX-319)", () => {
	test("an allowed chat is refused ticket manual N on a planner's draft and on the owner's ticket, told they are not its own; their steps stay as they were [FOX-319 AC3]", async () => {
		const { w, d, clone } = await draftWorld();
		const theirs = await draft(await planner(d, clone), "Planner draft");
		const s = await allowedChat(d, clone);
		await refusedOnOthers(w, s, [theirs, ownersTicket(w)]);
	});

	test("a planner is refused ticket manual N on another planner's draft, an allowed chat's draft and the owner's ticket, told they are not its own; their steps stay as they were [FOX-319 AC3]", async () => {
		const { w, d, clone } = await draftWorld();
		const others = [
			await draft(await planner(d, clone), "Another planner's draft"),
			await draft(await allowedChat(d, clone), "Chat draft"),
			ownersTicket(w),
		];
		await refusedOnOthers(w, await planner(d, clone), others);
	});
});
