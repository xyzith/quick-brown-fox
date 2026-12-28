/**
 * FOX-102 (cancelling a ticket cleans up after it) on the FOX-68 world
 * (`finish-world.ts`): the owner's cancel through the API, the runner's
 * one log event about the cleanup, a worker of the ticket's lead session,
 * and what is left of a session on disk.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunnerId, SessionInfo, TicketStatus } from "@fox/shared";
import type { DeviceClient } from "../../src/devtools/device.ts";
import { controlSocket } from "../../src/paths.ts";
import { workerCall } from "../../src/worker-cli.ts";
import { ownerHeaders } from "./access.ts";
import type { FinishWorld } from "./finish-world.ts";
import {
	hasBranch,
	sessionIdle,
	sessionInitLine,
	worktreeOf,
} from "./reassign.ts";
import { git, waitFor } from "./util.ts";

/** POST /admin/api/tickets/:id/status as the owner's page sends it. */
export async function moveTicket(
	w: FinishWorld,
	id: number,
	to: TicketStatus,
	extra: Record<string, unknown> = {},
) {
	const res = await fetch(`${w.http}/admin/api/tickets/${id}/status`, {
		method: "POST",
		headers: {
			...(await ownerHeaders()),
			"X-Fox": "1",
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ to, ...extra }),
	});
	assert.equal(res.status, 200, `move FOX-${id} to ${to}: ${await res.text()}`);
}

/** The owner cancels ticket `id` (the API the 工單 detail's cancel uses). */
export const cancelByOwner = (w: FinishWorld, id: number) =>
	moveTicket(w, id, "cancelled");

/** The runner's cleanup events on ticket `id` (text starting 「Cleanup 」). */
export const cleanupEvents = (w: FinishWorld, id: number) =>
	w.tickets
		.events(id)
		.filter((e) => e.by === "runner" && /^Cleanup /.test(e.text));

/** Waits (bounded) for the runner's cleanup event on ticket `id`; its text. */
export function cleanupLogged(w: FinishWorld, id: number, ms = 10_000) {
	return waitFor(
		() => cleanupEvents(w, id)[0]?.text,
		`the runner's cleanup event on FOX-${id}`,
		ms,
	).catch((e: Error) => {
		const last = w.tickets
			.events(id)
			.slice(-4)
			.map((x) => `${x.by}: ${x.text}`)
			.join(" | ");
		throw new Error(`${e.message}; last events: ${last}`);
	});
}

/** Session `sid`'s worktree and its local branch fox/<id8> are both gone. */
export function sessionGone(w: FinishWorld, role: RunnerId, sid: string) {
	return (
		!existsSync(worktreeOf(w, role, sid)) &&
		!hasBranch(w.clones[role], `fox/${sid.slice(0, 8)}`)
	);
}

/** The pid meta.json recorded for session `sid` (its claude). */
export async function claudePid(w: FinishWorld, role: RunnerId, sid: string) {
	const meta = JSON.parse(
		await readFile(
			join(w.paths[role].stateDir, "sessions", sid, "meta.json"),
			"utf8",
		),
	) as { pid?: number };
	assert.ok(meta.pid, `session ${sid} has a claude pid`);
	return meta.pid;
}

/** Whether `pid` is a live process (a zombie counts as gone). */
export function processAlive(pid: number) {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat.slice(stat.lastIndexOf(")") + 2)[0] !== "Z";
	} catch {
		return false;
	}
}

/** `role`'s session.list as the device gets it. */
export async function listedOn(
	d: DeviceClient,
	role: RunnerId,
): Promise<SessionInfo[]> {
	return (
		await d.request<{ sessions: SessionInfo[] }, "session.list">(
			"session.list",
			{},
			role,
		)
	).sessions;
}

/** Waits until the device's list of `role` says session `sid` is busy (mid-turn). */
export const busyOn = (d: DeviceClient, role: RunnerId, sid: string) =>
	waitFor(
		async () =>
			(await listedOn(d, role)).find((s) => s.sessionId === sid)?.busy,
		`session ${sid} mid-turn`,
		10_000,
	);

/**
 * A worker of ticket `id`'s lead session `lead` on `role`, with a worktree
 * of its own and an uncommitted change there: made by a hand-started
 * manager's `worker create` (ticket sessions do not drive workers), then
 * recorded as the lead's worker on the ticket (meta `parent` and `ticket`),
 * as FOX-41's 驗收 test does. Returns its id and worktree path.
 */
export async function leadWorker(
	w: FinishWorld,
	d: DeviceClient,
	role: RunnerId,
	id: number,
	lead: string,
) {
	const mgr = await d.command(
		"session.create",
		{ cwd: "work/fox", prompt: "plan", manager: true },
		undefined,
		role,
	);
	assert.equal(mgr.ok, true, mgr.error ?? "");
	const { sessionId: mid } = mgr.result as { sessionId: string };
	const token = (await sessionInitLine(w, role, mid)).foxEnv.FOX_SESSION_TOKEN;
	const wk = (await workerCall(controlSocket(w.paths[role]), token, "create", {
		prompt: "part",
	})) as { sessionId: string; path: string };
	await sessionIdle(w, role, wk.sessionId);
	// The result's doneAt write lands first; then the worker is the lead's.
	await waitFor(async () => {
		const m = JSON.parse(await readFile(metaOf(w, role, wk.sessionId), "utf8"));
		return m.doneAt !== undefined;
	}, `worker ${wk.sessionId} done`);
	const path = metaOf(w, role, wk.sessionId);
	const meta = JSON.parse(await readFile(path, "utf8"));
	await writeFile(path, JSON.stringify({ ...meta, parent: lead, ticket: id }));
	await writeFile(join(wk.path, "worker-wip.txt"), "uncommitted\n");
	return { sid: wk.sessionId, path: worktreeOf(w, role, wk.sessionId) };
}

const metaOf = (w: FinishWorld, role: RunnerId, sid: string) =>
	join(w.paths[role].stateDir, "sessions", sid, "meta.json");

/** Whether fox-sync (the bare canonical copy) has branch `branch`. */
export const onFoxSync = (w: FinishWorld, branch: string) =>
	git(w.up, "branch", "--list", branch) !== "";
