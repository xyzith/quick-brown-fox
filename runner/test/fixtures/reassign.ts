/**
 * FOX-65 (reassigning a ready ticket to the other runner) on the FOX-68
 * world (`finish-world.ts`): the signed reassign grant, the reassign POST,
 * tickets that ran on a runner and came back to ready, and what a runner
 * left on disk (sessions, worktrees, briefs, spent grants).
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
	approvalNote,
	type RunnerId,
	type SigningKey,
	signAuthorization,
	type Ticket,
	type TicketAuthorization,
} from "@fox/shared";
import type { DeviceClient } from "../../src/devtools/device.ts";
import { controlSocket } from "../../src/paths.ts";
import { ticketCall } from "../../src/worker-cli.ts";
import { ownerHeaders } from "./access.ts";
import { type FinishWorld, finishReady, finishTicket } from "./finish-world.ts";
import { git, waitFor } from "./util.ts";

/** What FOX-65 adds to a ticket: where it was moved from and to. */
export type Handover = {
	from: RunnerId;
	to: RunnerId;
	at: string;
	head?: string;
	branch?: string;
};
export type ReassignedTicket = Ticket & { handover?: Handover };

/**
 * The owner's reassign grant for `t` as it is now: a start authorization
 * naming the target runner, keeping the stored grant's 補充指示 and the
 * overrule notes in force (decision D2).
 */
export function reassignGrant(
	key: SigningKey,
	t: Ticket,
	runner: RunnerId,
	o: { prompt?: string } = {},
): Promise<TicketAuthorization> {
	// `runner` is FOX-65's new option of signAuthorization.
	const opts = { prompt: o.prompt ?? approvalNote(t), runner };
	return signAuthorization(
		key,
		t,
		opts as Parameters<typeof signAuthorization>[2],
	);
}

/** POST /admin/api/tickets/:id/reassign as the owner's page sends it. */
export async function postReassign(
	w: FinishWorld,
	id: number,
	body: unknown,
): Promise<{ status: number; error?: string; ticket?: ReassignedTicket }> {
	const res = await fetch(`${w.http}/admin/api/tickets/${id}/reassign`, {
		method: "POST",
		headers: {
			...(await ownerHeaders()),
			"X-Fox": "1",
			"Content-Type": "application/json",
		},
		body: JSON.stringify(body),
	});
	const text = await res.text();
	let json: { error?: string; ticket?: ReassignedTicket } = {};
	try {
		json = JSON.parse(text);
	} catch {
		json = { error: text };
	}
	return { status: res.status, ...json };
}

/** Signs a reassign of ticket `id` to `to` and posts it. */
export async function reassignTo(
	w: FinishWorld,
	key: SigningKey,
	id: number,
	to: RunnerId,
) {
	return postReassign(w, id, {
		authorization: await reassignGrant(key, finishTicket(w, id), to),
	});
}

/** The session `sid` stops on a blocker: the ticket is blocked. */
export function blockOn(
	w: FinishWorld,
	id: number,
	sid: string,
	need?: string,
) {
	w.tickets.sessionOp(id, sid, "blocker", {
		where: "測試",
		need: need ?? "等擁有者回答",
	});
}

/** The owner answers: ready with a fresh grant (`prompt` = its 補充指示). */
export async function answerReady(
	w: FinishWorld,
	key: SigningKey,
	id: number,
	prompt?: string,
) {
	w.tickets.setStatusByUser(
		id,
		"ready",
		undefined,
		await signAuthorization(key, finishTicket(w, id), {
			...(prompt && { prompt }),
		}),
	);
}

/** blockOn, then answerReady. */
export async function blockAndAnswer(
	w: FinishWorld,
	key: SigningKey,
	id: number,
	sid: string,
	o: { prompt?: string; need?: string } = {},
) {
	blockOn(w, id, sid, o.need);
	await answerReady(w, key, id, o.prompt);
}

/**
 * A ready ticket that ran on `role` (by hand: op start from a session that
 * never existed on that runner, no worktree) and came back to ready
 * through an answered blocker. Returns its id and that session's id.
 */
export async function ranOnReady(
	w: FinishWorld,
	key: SigningKey,
	role: RunnerId,
	title: string,
	o: {
		prompt?: string;
		need?: string;
		before?: (id: number, sid: string) => void;
	} = {},
) {
	const id = await finishReady(w, title);
	const sid = `${role}-old-${id}`;
	w.tickets.start(id, sid, role);
	o.before?.(id, sid);
	await blockAndAnswer(w, key, id, sid, o);
	return { id, sid };
}

/** The session ids in `role`'s state dir. */
export const sessionDirs = async (w: FinishWorld, role: RunnerId) =>
	(await readdir(join(w.paths[role].stateDir, "sessions")).catch(
		() => [],
	)) as string[];

/** A session's out.jsonl as text ('' while there is none). */
export const sessionOut = (w: FinishWorld, role: RunnerId, sid: string) =>
	readFile(
		join(w.paths[role].stateDir, "sessions", sid, "out.jsonl"),
		"utf8",
	).catch(() => "");

/** The fake claude's first line in a session: cwd, argv, FOX_ env. */
export function sessionInitLine(w: FinishWorld, role: RunnerId, sid: string) {
	return waitFor(async () => {
		const out = await sessionOut(w, role, sid);
		if (!out) return undefined;
		return JSON.parse(out.split("\n")[0]) as {
			cwd: string;
			argv: string[];
			foxEnv: Record<string, string>;
		};
	}, `init line of ${sid} on ${role}`);
}

/** The session's worktree on `role` (stateDir/worktrees/<sid>). */
export const worktreeOf = (w: FinishWorld, role: RunnerId, sid: string) =>
	join(w.paths[role].stateDir, "worktrees", sid);

/** The grant ids `role` has spent (stateDir/used-auths.json). */
export async function spentOn(
	w: FinishWorld,
	role: RunnerId,
): Promise<string[]> {
	const raw = await readFile(
		join(w.paths[role].stateDir, "used-auths.json"),
		"utf8",
	).catch(() => "{}");
	return Object.keys(JSON.parse(raw) as Record<string, unknown>);
}

/** Ticket `id` running on `role`; resolves to its newest session id. */
export const runningOn = (w: FinishWorld, id: number, role: RunnerId) =>
	waitFor(() => {
		const t = finishTicket(w, id);
		return t.status === "running" && t.ranOn === role && t.sessions.at(-1);
	}, `ticket ${id} running on ${role}`) as Promise<string>;

/** Whether the local branch `branch` exists in `clone`. */
export const hasBranch = (clone: string, branch: string) =>
	git(clone, "branch", "--list", branch) !== "";

/** The FOX-65 reassign event's text on ticket `id`, if any. */
export const reassignEvent = (w: FinishWorld, id: number) =>
	w.tickets.events(id).find((e) => e.text.startsWith("Reassigned: "))?.text;

/**
 * The session's own hand-in (`ticket status review` through the runner's
 * control socket, which pushes its branch to fox-sync).
 */
export async function handInFrom(w: FinishWorld, role: RunnerId, sid: string) {
	const token = (await sessionInitLine(w, role, sid)).foxEnv.FOX_SESSION_TOKEN;
	return ticketCall(controlSocket(w.paths[role]), token, "status", {
		status: "review",
		subject: "add the work",
	});
}

/** Whether the session's last turn has its result (nothing in flight). */
export function sessionIdle(w: FinishWorld, role: RunnerId, sid: string) {
	return waitFor(async () => {
		const lines = (await sessionOut(w, role, sid))
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l) as { type?: string });
		const lastUser = lines.findLastIndex((l) => l.type === "user");
		return lines.findIndex((l, i) => i > lastUser && l.type === "result") > 0;
	}, `the last turn of ${sid}`);
}

/** Stops `role`'s runner and waits until the hub has no connection for it. */
export async function stopRunner(w: FinishWorld, role: RunnerId) {
	await w.live[role]?.stop();
	delete w.live[role];
	await waitFor(() => !w.relay.runnerState(role).online, `${role} offline`);
}

/** The owner pauses (or resumes) `role`'s auto-start, signed by the device. */
export async function autoStart(
	w: Pick<FinishWorld, "relay">,
	d: DeviceClient,
	role: RunnerId,
	on: boolean,
) {
	await waitFor(
		() => (role === "rho" ? d.runner("rho")?.online : d.isOnline("nova")),
		`device sees ${role}`,
	);
	const a = await d.command("runner.autostart", { on }, undefined, role);
	if (!a.ok) throw new Error(`runner.autostart ${role}: ${a.error}`);
	await waitFor(
		() => w.relay.runnerState(role).autoStart === on,
		`the hub sees ${role}'s auto-start ${on}`,
	);
}
