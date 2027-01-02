import assert from "node:assert/strict";
import { afterEach, before, describe, test } from "node:test";
import { busyOn, processAlive } from "./fixtures/cancel-cleanup.ts";
import {
	finishDevice,
	finishRunnerProcess,
	finishSetup,
} from "./fixtures/finish-world.ts";
import { turnOver } from "./fixtures/idle-close.ts";
import {
	heldTurn,
	leftoverCleanup,
	restartUnder,
} from "./fixtures/leftover.ts";
import { sessionInitLine } from "./fixtures/reassign.ts";
import { stoppedWorld } from "./fixtures/session-stopped.ts";
import { runnerCli, sleep } from "./fixtures/util.ts";

interface WorkerSaid {
	sessionId: string;
	state: string;
	result?: string;
}

before(() => finishSetup("fox-e2e-leftover-worker-"));
afterEach(leftoverCleanup);

async function workerLeftMidTurn() {
	const w = await stoppedWorld();
	const proc = await finishRunnerProcess(w, "nova");
	const d = await finishDevice(w);
	const { sessionId: manager } = await d.request<
		{ sessionId: string },
		"session.create"
	>("session.create", { cwd: w.clones.nova, prompt: "lead", manager: true });
	await turnOver(w, d, manager);
	const env = (await sessionInitLine(w, "nova", manager)).foxEnv;
	const worker = async <T = WorkerSaid>(...args: string[]) => {
		const r = await runnerCli(env, ["worker", ...args]);
		assert.equal(r.code, 0, `worker ${args[0]}: ${r.stderr}`);
		return JSON.parse(r.stdout) as T;
	};
	const { sessionId: id } = await worker("create", "first part");
	assert.deepEqual(stateAndResult(await worker("wait", id)), {
		state: "idle",
		result: "echo: first part",
	});
	const { text, release } = heldTurn(w);
	await worker("send", id, text);
	await busyOn(d, "nova", id);
	const pid = await restartUnder(w, proc, id);
	return { worker, id, pid, release };
}

const stateAndResult = ({ state, result }: WorkerSaid) => ({ state, result });

const assertInTurn = (pid: number) =>
	assert.ok(processAlive(pid), "the worker's claude is still in its turn");

describe("a manager's worker whose claude outlives its runner (FOX-422)", () => {
	test("worker list and worker read say busy while its claude runs [FOX-422 AC1]", async () => {
		const { worker, id, pid } = await workerLeftMidTurn();
		const { workers } = await worker<{ workers: WorkerSaid[] }>("list");
		const read = await worker("read", id);
		assertInTurn(pid);
		assert.deepEqual(
			{
				list: workers.find((x) => x.sessionId === id)?.state,
				read: read.state,
			},
			{ list: "busy", read: "busy" },
		);
	});

	test("worker wait returns only once the turn ended, with that turn's result [FOX-422 AC2]", async () => {
		const { worker, id, pid, release } = await workerLeftMidTurn();
		const waited = worker("wait", id).then(stateAndResult);
		const early = await Promise.race([
			waited,
			sleep(5_000).then(() => "still waiting"),
		]);
		assertInTurn(pid);
		assert.equal(early, "still waiting", "worker wait before the turn ended");
		await release();
		assert.deepEqual(await waited, {
			state: "exited",
			result: "SH 0\nfinished\n",
		});
	});
});
