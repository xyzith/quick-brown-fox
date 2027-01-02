import type { Socket } from "node:net";
import { isSessionId } from "@fox/shared";
import { MAX_LIVE_WORKERS } from "../manager.ts";
import type { Runner } from "../runner.ts";
import type { ControlIn, ControlOut, WorkerOp } from "./control.ts";

const WORKER_OPS: readonly WorkerOp[] = [
	"create",
	"list",
	"send",
	"wait",
	"read",
	"close",
];

/** Longest a `worker wait` blocks; under claude's 10 minute Bash cap. */
const MAX_WAIT_S = 540;

/** `fox-runner worker`: a manager's own worker sessions. */
export class WorkerOps {
	readonly #r: Runner;

	constructor(r: Runner) {
		this.#r = r;
	}

	/** One `fox-runner worker …` call: reply once, then close. */
	async onWorker(sock: Socket, msg: Extract<ControlIn, { t: "worker" }>) {
		const reply = (m: ControlOut) => {
			if (!sock.destroyed) sock.end(`${JSON.stringify(m)}\n`);
		};
		try {
			if (typeof msg.token !== "string" || !msg.token)
				throw new Error(
					"no FOX_SESSION_TOKEN: run this from a manager session",
				);
			const s = await this.#r.sessions.sessionByToken(msg.token);
			if (s?.planner)
				throw new Error(
					"a planner session cannot drive workers; it only drafts tickets (ticket draft create|update)",
				);
			const managerId = s?.manager ? s.id : undefined;
			if (!managerId) throw new Error("unknown or expired manager token");
			if (!WORKER_OPS.includes(msg.op))
				throw new Error(`unknown worker op ${String(msg.op)}`);
			const args =
				typeof msg.args === "object" && msg.args !== null ? msg.args : {};
			const result = await this.#workerOp(managerId, msg.op, args);
			reply({ t: "worker.result", ok: true, result });
		} catch (e) {
			reply({ t: "worker.result", ok: false, error: (e as Error).message });
		}
	}

	async #workerOp(
		managerId: string,
		op: WorkerOp,
		a: Record<string, unknown>,
	): Promise<unknown> {
		const mine = async () =>
			(await this.#r.sessions.list()).filter((s) => s.parent === managerId);
		const worker = async () => {
			const id = a.id;
			if (typeof id !== "string" || !isSessionId(id))
				throw new Error("needs a worker id (UUID)");
			if ((await this.#r.sessions.parentOf(id)) !== managerId)
				throw new Error(`not your worker: ${id}`);
			return id;
		};
		const text = (k: string) => {
			const v = a[k];
			if (typeof v !== "string" || !v.trim() || v.length > 100_000)
				throw new Error(`needs ${k} text`);
			return v;
		};
		switch (op) {
			case "create": {
				const prompt = text("prompt");
				const cwd =
					typeof a.cwd === "string" && a.cwd
						? a.cwd
						: await this.#r.sessions.repoDirOf(managerId);
				if (!cwd?.startsWith("/")) throw new Error("cwd must be absolute");
				const base = typeof a.base === "string" && a.base ? a.base : undefined;
				if (base?.startsWith("-")) throw new Error(`bad base: ${base}`);
				const live = (await mine()).filter((s) => s.running).length;
				if (live >= MAX_LIVE_WORKERS)
					throw new Error(
						`${live} workers already running (max ${MAX_LIVE_WORKERS}); wait for or close one`,
					);
				const sessionId = await this.#r.sessions.create(cwd, prompt, {
					worktree: base ? { base } : {},
					parent: managerId,
					ticket: await this.#r.sessions.ticketOf(managerId),
				});
				this.#r.log(`manager ${managerId} started worker ${sessionId}`);
				const info = (await mine()).find((s) => s.sessionId === sessionId);
				return {
					sessionId,
					branch: info?.worktree?.branch,
					base: info?.worktree?.base,
					path: info?.cwd,
				};
			}
			case "list":
				return {
					workers: await Promise.all(
						(await mine()).map(async (s) => ({
							sessionId: s.sessionId,
							title: s.title,
							state: await this.#r.sessions.stateWithLeftover(s.sessionId),
							branch: s.worktree?.branch,
							base: s.worktree?.base,
							path: s.cwd,
							worktreeRemoved: s.worktree?.removed,
						})),
					),
				};
			case "send": {
				const id = await worker();
				await this.#r.sessions.send(id, text("text"));
				return { sessionId: id };
			}
			case "wait": {
				const id = await worker();
				const t = Number(a.timeout ?? MAX_WAIT_S);
				const secs = Number.isFinite(t)
					? Math.min(Math.max(t, 1), MAX_WAIT_S)
					: MAX_WAIT_S;
				const state = await this.#r.sessions.waitIdle(id, secs * 1000);
				return {
					sessionId: id,
					state,
					result:
						state === "timeout"
							? undefined
							: await this.#r.sessions.lastResult(id),
					...this.#waitingOn(id, state),
				};
			}
			case "read": {
				const id = await worker();
				const state = await this.#r.sessions.stateWithLeftover(id);
				return {
					sessionId: id,
					state,
					result: await this.#r.sessions.lastResult(id),
					...this.#waitingOn(id, state),
				};
			}
			case "close":
				return this.#r.sessions.close(await worker());
		}
	}

	/**
	 * For a waiting worker: what it is blocked on. Its `result` is the
	 * previous turn's, so without this a manager misreads the state.
	 */
	#waitingOn(id: string, state: string) {
		if (state !== "waiting") return {};
		return {
			waitingOn: this.#r.sessions.pendingQuestions(id),
			note: "result is from the previous turn; this worker is blocked on waitingOn until the user answers in the web UI",
		};
	}
}
