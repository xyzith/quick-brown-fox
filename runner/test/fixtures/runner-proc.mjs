/**
 * A runner as a process of its own (finish-world.ts: finishRunnerProcess):
 * `node --import tsx runner-proc.mjs`, its options as JSON in
 * FOX_RUNNER_PROC (what finishRunner gives an in-process one, the Access
 * headers already signed; `fakeArgs`: the fake claude's own options). Runs
 * until killed; logs to stderr.
 */
import { Runner } from "../../src/runner.ts";

const o = JSON.parse(process.env.FOX_RUNNER_PROC ?? "{}");
const r = new Runner({
	paths: o.paths,
	role: o.role,
	repos: o.repos,
	home: o.home,
	hubUrl: o.hubUrl,
	hubHeaders: async () => o.headers,
	claude: { bin: process.execPath, prefixArgs: [o.fake, ...(o.fakeArgs ?? [])] },
	log: (m) => console.error(`[${o.role} proc] ${m}`),
	selfCheckIntervalMs: 150,
	quotaProbeIdleMs: 3_600_000,
});
await r.start();
