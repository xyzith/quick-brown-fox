/**
 * FOX-173 helpers (a waiting ticket session's claude closed after its turn,
 * resumed when woken), on the FOX-161 world (`test-yield.ts`): the claude
 * processes a session had (fake claude's init lines carry run and
 * resumed), the session as session.list gives it, a ticket session whose
 * turn is over, a machine going down (runner and claudes killed),
 * and fake claude's own transcript under a runner's claude config dir.
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunnerId, SessionInfo } from "@fox/shared";
import type { DeviceClient } from "../../src/devtools/device.ts";
import { claudePid, listedOn, processAlive } from "./cancel-cleanup.ts";
import {
	type FinishWorld,
	finishReady,
	type finishRunnerProcess,
} from "./finish-world.ts";
import { runningOn, sessionIdle, sessionOut } from "./reassign.ts";
import { waitFor } from "./util.ts";

export interface ClaudeInit {
	session_id: string;
	/** One per process: its pid is that of its own sandbox. */
	run: string;
	resumed: boolean;
}

/** Every init line in session `sid`'s out.jsonl on `role`, in order (one per turn). */
export async function claudeInits(
	w: FinishWorld,
	role: RunnerId,
	sid: string,
): Promise<ClaudeInit[]> {
	const inits: ClaudeInit[] = [];
	for (const l of (await sessionOut(w, role, sid)).split("\n")) {
		if (!l) continue;
		let o: { type?: string; subtype?: string } & Partial<ClaudeInit>;
		try {
			o = JSON.parse(l);
		} catch {
			continue;
		}
		if (o.type === "system" && o.subtype === "init")
			inits.push({
				session_id: String(o.session_id),
				run: String(o.run),
				resumed: Boolean(o.resumed),
			});
	}
	return inits;
}

/** Session `sid` as runner `role` lists it (session.list over the device). */
export async function sessionListed(
	d: DeviceClient,
	role: RunnerId,
	sid: string,
): Promise<SessionInfo | undefined> {
	return (await listedOn(d, role)).find((s) => s.sessionId === sid);
}

/**
 * A claude config dir for a runner (option `claudeConfigDir`) under the
 * world's dir, logged in, so fake claude writes each session's transcript
 * there.
 */
export async function claudeConfigOf(w: FinishWorld, role: RunnerId) {
	const dir = join(w.dir, `${role}-claude`);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await writeFile(
		join(dir, ".credentials.json"),
		JSON.stringify({
			claudeAiOauth: {
				accessToken: "fake-access",
				refreshToken: "fake-refresh",
				subscriptionType: "max",
			},
		}),
		{ mode: 0o600 },
	);
	return dir;
}

/** The path of session `sid`'s transcript under claude config dir `dir` (projects/<cwd>/<sid>.jsonl), if any. */
export async function transcriptOf(dir: string, sid: string) {
	const root = join(dir, "projects");
	for (const p of await readdir(root).catch(() => [] as string[])) {
		const f = join(root, p, `${sid}.jsonl`);
		if (existsSync(f)) return f;
	}
	return undefined;
}

/** A ticket started on NOVA whose first turn is over. */
export async function idleTicket(
	w: FinishWorld,
	d: DeviceClient,
	title: string,
) {
	const id = await finishReady(w, title);
	const sid = await runningOn(w, id, "nova");
	await turnOver(w, d, sid);
	return { id, sid };
}

/** The session's last turn is over, for the runner too. */
export async function turnOver(w: FinishWorld, d: DeviceClient, sid: string) {
	await sessionIdle(w, "nova", sid);
	await waitFor(async () => {
		const s = await sessionListed(d, "nova", sid);
		return s?.doneAt && !s.busy;
	}, `${sid} has no turn running`);
}

/** SIGKILLs every fake claude of `role`'s sessions; resolves once they are gone. */
export async function killClaudes(w: FinishWorld, role: RunnerId) {
	const dir = join(w.paths[role].stateDir, "sessions");
	for (const sid of await readdir(dir).catch(() => [] as string[])) {
		const pid = await claudePid(w, role, sid).catch(() => undefined);
		if (!pid || !processAlive(pid) || !isFake(pid)) continue;
		try {
			// The group: bwrap's pid alone would leave the claude inside it.
			process.kill(-pid, "SIGKILL");
		} catch {}
		await waitFor(() => !processAlive(pid), `claude ${pid} of ${sid} gone`);
	}
}

function isFake(pid: number) {
	try {
		return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("fake-claude");
	} catch {
		return false;
	}
}

type Proc = Awaited<ReturnType<typeof finishRunnerProcess>>;

/** The machine goes down: `role`'s runner gets SIGKILL, then (unless `spare`) its claudes. */
export async function killRunner(
	w: FinishWorld,
	role: RunnerId,
	proc: Proc,
	o: { spare?: boolean } = {},
) {
	proc.kill("SIGKILL");
	await waitFor(
		() => proc.signalCode !== null && !w.relay.runnerState(role).online,
		`${role}'s runner killed`,
	);
	if (!o.spare) await killClaudes(w, role);
}
