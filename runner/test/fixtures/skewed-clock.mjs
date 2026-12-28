/**
 * Preload (NODE_OPTIONS=--import) that shifts this process's wall clock
 * (FOX-136): Date.now() and new Date() only; performance.now(), timers and
 * file times stay real. Only the process running the test file
 * SKEWED_CLOCK_FILE is touched; npx, tsx, the test runner, fake claude and
 * the runner CLI load this too and keep their clock.
 *
 * SKEWED_CLOCK_LAG_MS: how far behind the clock runs from the start.
 * SKEWED_CLOCK_STEP_MS: how far it steps back each time, 2 s after a fake
 *   `.fox/test-*` script starts, i.e. while its run is being timed.
 * SKEWED_CLOCK_LOG: gets one JSON line for the start and for each step, so
 *   the caller can tell that the clock really moved.
 */
import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const {
	SKEWED_CLOCK_FILE: file,
	SKEWED_CLOCK_LAG_MS: lag = "0",
	SKEWED_CLOCK_STEP_MS: step = "0",
	SKEWED_CLOCK_LOG: log,
} = process.env;

if (file && log && process.argv[1]?.endsWith(`/${file}`)) {
	const RealDate = Date;
	let behind = Number(lag);
	const now = () => RealDate.now() - behind;
	// A proxy, so instanceof Date still holds for dates made elsewhere.
	globalThis.Date = new Proxy(RealDate, {
		construct: (target, args, newTarget) =>
			Reflect.construct(target, args.length ? args : [now()], newTarget),
		apply: () => new RealDate(now()).toString(),
		get: (target, key) => (key === "now" ? now : Reflect.get(target, key)),
	});
	const note = (event) =>
		appendFileSync(
			log,
			`${JSON.stringify({ event, dateNow: Date.now(), newDate: new Date().getTime(), real: RealDate.now() })}\n`,
		);
	note("start");

	if (Number(step)) {
		const { spawn } = childProcess;
		childProcess.spawn = (cmd, args, ...rest) => {
			if (
				Array.isArray(args) &&
				/\/\.fox\/test-(unit|e2e)$/.test(String(args[0]))
			)
				setTimeout(() => {
					behind += Number(step);
					note("step");
				}, 2_000);
			return spawn(cmd, args, ...rest);
		};
		syncBuiltinESMExports();
	}
}
