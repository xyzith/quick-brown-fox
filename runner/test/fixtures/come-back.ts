/**
 * FOX-291: what a ticket's session is told when the ticket comes back to it.
 * A running ticket of the fake claude whose spec, and what its session
 * records, are marker texts no other part of a message can hold; the tests
 * run the session's own `ticket` CLI themselves.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SigningKey, TicketKind } from "@fox/shared";
import { answerReceived } from "./art-answer.ts";
import {
	type FinishWorld,
	finishDevice,
	finishRunner,
	finishTicket,
	finishWorld,
} from "./finish-world.ts";
import {
	answerReady,
	handInFrom,
	runningOn,
	sessionIdle,
	sessionInitLine,
	worktreeOf,
} from "./reassign.ts";
import { git, runnerCli } from "./util.ts";

export const BACK_TITLE = "a walnut lamp";
export const BACK_STORY = "STORY-MARK: as the owner, I want it to hum at dusk.";
export const BACK_CRITERIA = [
	"CRIT-ONE: Given dusk, Then the lamp hums",
	"CRIT-TWO: Given dawn, Then the lamp is silent",
];
/** What the session records while it works (`backRecord`). */
export const BACK_PROGRESS = "PROGRESS-MARK the shade is drawn";
export const BACK_FOLLOWUP = "FOLLOWUP-MARK the old socket rattles";

export interface BackTicket {
	w: FinishWorld;
	key: SigningKey;
	id: number;
	sid: string;
	env: Record<string, string>;
}

/** A world with only NOVA running, and a paired device. */
export async function novaWorld(o: Parameters<typeof finishWorld>[0] = {}) {
	const w = await finishWorld(o);
	await finishRunner(w, "nova");
	return { w, d: await finishDevice(w) };
}

/** A ticket with the marker spec, running on NOVA; its first turn is over. */
export async function backTicket(
	w: FinishWorld,
	key: SigningKey,
	o: { kind?: TicketKind; prompt?: string } = {},
): Promise<BackTicket> {
	const { id } = w.tickets.create(
		{
			title: BACK_TITLE,
			repo: "fox",
			story: BACK_STORY,
			acceptance: BACK_CRITERIA,
			...(o.kind && { kind: o.kind }),
		},
		"user",
	);
	await answerReady(w, key, id, o.prompt);
	const sid = await runningOn(w, id, "nova");
	const env = (await sessionInitLine(w, "nova", sid)).foxEnv;
	await sessionIdle(w, "nova", sid);
	return { w, key, id, sid, env };
}

/** The session runs `ticket <args>`. */
export async function backCli(t: BackTicket, ...args: string[]) {
	const r = await runnerCli(t.env, ["ticket", ...args]);
	assert.equal(r.code, 0, `ticket ${args[0]}: ${r.stderr}`);
}

/** The session records a progress note and a followup. */
export async function backRecord(t: BackTicket) {
	await backCli(t, "progress", BACK_PROGRESS);
	await backCli(
		t,
		"followup",
		"--title",
		BACK_FOLLOWUP,
		"--note",
		"seen on the way",
	);
	const events = t.w.tickets.events(t.id).map((e) => e.text);
	assert.ok(events.some((e) => e.includes(BACK_PROGRESS)));
	assert.equal(finishTicket(t.w, t.id).followups[0]?.title, BACK_FOLLOWUP);
}

/** The session stops on a blocker at `where`. */
export async function backBlock(t: BackTicket, where: string, need: string) {
	await backCli(t, "blocker", "--where", where, "--need", need);
	assert.equal(finishTicket(t.w, t.id).status, "blocked");
}

/** The session commits `file` in its worktree and hands the ticket in. */
export async function backHandIn(t: BackTicket, file: string, text: string) {
	const wt = worktreeOf(t.w, "nova", t.sid);
	await writeFile(join(wt, file), text);
	git(wt, "add", ".");
	git(wt, "commit", "-qm", `the lamp: ${file}`);
	await handInFrom(t.w, "nova", t.sid);
	assert.equal(finishTicket(t.w, t.id).status, "review");
}

/** Message `n` that the ticket's one session got. */
export async function backMessage(t: BackTicket, n: number) {
	const { text } = await answerReceived(t.w, "nova", t.sid, n);
	assert.equal(await runningOn(t.w, t.id, "nova"), t.sid, "the same session");
	return text;
}

/** The message holds every one of `parts`. */
export function hasAll(text: string, parts: string[]) {
	for (const part of parts)
		assert.ok(text.includes(part), `has "${part}": ${text}`);
}

/** The message holds none of `parts`. */
export function hasNone(text: string, parts: string[]) {
	const found = parts.filter((p) => text.includes(p));
	assert.deepEqual(found, [], `these are not sent again; got: ${text}`);
}

/** The message holds nothing of the marker spec. */
export const hasNoSpec = (text: string) =>
	hasNone(text, [BACK_STORY, ...BACK_CRITERIA]);
