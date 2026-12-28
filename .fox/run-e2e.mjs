/**
 * Runs the e2e files given (absolute or relative to the cwd) one after
 * another and prints one TAP stream. A file that fails runs once more
 * (FOX-191): only its second run is printed and counted, and one that passes
 * then is named in a `# flaky: …` line at the end. `# file done <path>`
 * (relative to the repo root) follows each file once its result stands, then
 * `# file time <path> <seconds>`, both runs of a rerun file together (FOX-284).
 * Run it with tsx's loader (`node --import tsx`): the test processes get the
 * same node options.
 */
import { relative, resolve } from "node:path";
import { run } from "node:test";
import { tap } from "node:test/reporters";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
/** The time limit of one run of a file. */
const TIMEOUT_MS = 600_000;
/** Node's totals of one run, in the order of its TAP summary. */
const COUNTS = {
	tests: "tests",
	suites: "suites",
	pass: "passed",
	fail: "failed",
	cancelled: "cancelled",
	skipped: "skipped",
	todo: "todo",
};
const SUMMARY_LINE = new RegExp(
	`^(${Object.keys(COUNTS).join("|")}|duration_ms) [\\d.]+$`,
);

/** One run of `file`: its events and node's summary of it. */
async function attempt(file) {
	const events = [];
	let summary;
	for await (const e of run({ files: [file], timeout: TIMEOUT_MS })) {
		// The run's own summary names no file.
		if (e.type === "test:summary" && !e.data.file) summary = e.data;
		events.push(e);
	}
	return { events, summary };
}

/** What failed in a run, on one line. */
const failures = (events) =>
	events
		.filter((e) => e.type === "test:fail" && !e.data.todo)
		.map(({ data: { name, details } }) => {
			const { error } = details;
			const why = String((error?.cause ?? error)?.message ?? error);
			return `${name} (${why.split("\n")[0].slice(0, 200)})`;
		})
		.join("; ");

const print = (text) => process.stdout.write(text);

const totals = Object.fromEntries(Object.keys(COUNTS).map((k) => [k, 0]));
const flaky = [];
const started = performance.now();
let number = 0;

print("TAP version 13\n");
for (const arg of process.argv.slice(2)) {
	const file = resolve(arg);
	const path = relative(ROOT, file);
	const began = performance.now();
	let result = await attempt(file);
	if (!result.summary.success) {
		const first = result;
		result = await attempt(file);
		if (result.summary.success)
			flaky.push(`${path} passed when run again; first: ${failures(first.events)}`);
	}
	const seconds = (performance.now() - began) / 1000;
	for (const e of result.events) {
		const { type, data } = e;
		const top = data?.nesting === 0;
		// One plan and one summary for the whole list, at the end.
		if (top && type === "test:plan") continue;
		if (top && type === "test:diagnostic" && SUMMARY_LINE.test(data.message))
			continue;
		if (top && (type === "test:pass" || type === "test:fail"))
			data.testNumber = ++number;
		for await (const chunk of tap([e]))
			if (!chunk.startsWith("TAP version ")) print(chunk);
	}
	print(`# file done ${path}\n# file time ${path} ${seconds.toFixed(1)}\n`);
	for (const [k, count] of Object.entries(COUNTS))
		totals[k] += result.summary.counts[count];
	if (!result.summary.success) process.exitCode = 1;
}
print(`1..${number}\n`);
for (const f of flaky) print(`# flaky: ${f}\n`);
for (const [k, n] of Object.entries(totals)) print(`# ${k} ${n}\n`);
print(`# duration_ms ${performance.now() - started}\n`);
