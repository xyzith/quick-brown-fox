/**
 * FOX-191: no ticket runs the full e2e. What a ticket session of each kind
 * and a planner are told (prompt, phase documents, brief), `ticket test
 * e2e` without --file refused, and the daily full test still running every
 * file. Each test its own finish world, whose fake `.fox/test-*` note
 * the arguments of each run.
 */
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, before, test } from "node:test";
import { hhmm, type TicketKind } from "@fox/shared";
import { DailyStore } from "../../hub/src/daily.ts";
import { ownerHeaders } from "./fixtures/access.ts";
import {
	type FinishWorld,
	finishDevice,
	finishReady,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { ticketPromptOf } from "./fixtures/phase-docs.ts";
import { runningOn, sessionInitLine } from "./fixtures/reassign.ts";
import { echoesOf } from "./fixtures/test-yield.ts";
import { runnerCli, waitFor } from "./fixtures/util.ts";

const FILES = ["runner/test/e2e-one.test.ts", "runner/test/e2e-two.test.ts"];

let daily: DailyStore | undefined;
before(() => finishSetup("fox-fox191-"));
afterEach(async () => {
	await finishTeardown();
	daily?.close();
	daily = undefined;
});

/** Fake suites that pass one test per file and note `<suite> <arguments>` in `log`. */
async function seed(work: string, log: string) {
	await mkdir(join(work, ".fox"), { recursive: true });
	await writeFile(
		join(work, ".fox/test-unit"),
		`echo "unit $*" >> '${log}'\necho "ok 1 - adds"\necho "# pass 1"\necho "# fail 0"\n`,
	);
	await writeFile(
		join(work, ".fox/test-e2e"),
		`if [[ \${1:-} == --list ]]; then printf '%s\\n' ${FILES.join(" ")}; exit 0; fi
echo "e2e $*" >> '${log}'
(($#)) || set -- ${FILES.join(" ")}
n=0
for f in "$@"; do n=$((n + 1)); echo "ok $n - $f"; done
echo "# pass $n"
echo "# fail 0"
`,
	);
	await mkdir(join(work, "runner/test"), { recursive: true });
	for (const f of FILES) await writeFile(join(work, f), "\n");
}

/** A world with NOVA online; `ran()`: the suites' runs so far. */
async function world(o: Parameters<typeof finishWorld>[0] = {}) {
	let log = "";
	const w = await finishWorld({
		...o,
		seed: async (work) => {
			log = join(work, "../ran.log");
			await seed(work, log);
		},
	});
	w.relay.setLimits({ nova: 5 });
	await finishRunner(w, "nova");
	const ran = async () =>
		(await readFile(log, "utf8").catch(() => ""))
			.split("\n")
			.filter(Boolean)
			.map((l) => l.trim());
	return { w, ran };
}

/** A started `kind` ticket: its id, FOX_ env, whole prompt and brief. */
async function start(w: FinishWorld, kind: TicketKind) {
	const id = await finishReady(w, `a ${kind} ticket`, { kind });
	const sid = await runningOn(w, id, "nova");
	const init = await sessionInitLine(w, "nova", sid);
	const [brief] = await waitFor(async () => {
		const echoes = await echoesOf(w, "nova", sid);
		return echoes.length > 0 && echoes;
	}, `the brief of the ${kind} ticket`);
	return {
		id,
		env: init.foxEnv,
		prompt: ticketPromptOf(init.argv),
		brief,
	};
}

/** Lines of `text` that match every one of `res`. */
const linesOf = (text: string, ...res: RegExp[]) =>
	text.split("\n").filter((l) => res.every((r) => r.test(l)));

test("a refactor ticket's prompt and brief: the change → unit and related e2e (--file) → review → hand in; no baseline, and nothing asks for a full e2e [FOX-191 AC1]", async () => {
	const { w } = await world();
	const { prompt, brief } = await start(w, "refactor");
	const told = `${prompt}\n${brief}`;
	const [flow] = linesOf(told, /^- Development flow/);
	assert.ok(flow, "a Development flow rule");
	assert.match(flow, /change.*→.*\bunit\b.*\be2e\b.*→ review.*→ hand in/, flow);
	assert.ok(
		linesOf(told, /ticket test e2e --file/, /related/i).length > 0,
		"runs the related e2e files with --file",
	);
	assert.deepEqual(linesOf(told, /baseline/i), [], "no baseline");
	// A sentence on a full e2e only forbids it or leaves it to the daily test.
	const asksFull = told
		.split(/\n|(?<=[.;:])\s+/)
		.filter(
			(s) =>
				/\bfull e2e|(without|no) `?--file/i.test(s) &&
				!/daily|never|\bnot\b|refuse/i.test(s),
		);
	assert.deepEqual(asksFull, [], "no step asks for a full e2e");
});

test("ticket test e2e without --file is refused in a session of any ticket kind, with --red too: it says to use --file, runs nothing and records nothing; with --file it runs [FOX-191 AC2]", async () => {
	const { w, ran } = await world();
	for (const kind of ["feature", "bug", "refactor", "docs"] as const) {
		const { id, env } = await start(w, kind);
		const before = (await ran()).length;
		const calls = [["e2e"], ...(kind === "feature" ? [["e2e", "--red"]] : [])];
		for (const args of calls) {
			const what = `${kind}: ticket test ${args.join(" ")}`;
			const r = await runnerCli(env, ["ticket", "test", ...args]);
			assert.notEqual(r.code, 0, `${what} is refused:\n${r.stdout}`);
			assert.match(`${r.stdout}\n${r.stderr}`, /--file/, what);
			assert.equal((await ran()).length, before, `${what} runs nothing`);
			assert.equal(finishTicket(w, id).tests.e2e, undefined, what);
		}
		const ok = await runnerCli(env, [
			"ticket",
			"test",
			"e2e",
			"--file",
			FILES[0],
		]);
		assert.equal(ok.code, 0, `${ok.stdout}\n${ok.stderr}`);
		assert.deepEqual((await ran()).slice(before), [`e2e ${FILES[0]}`]);
		assert.equal(finishTicket(w, id).tests.e2e?.pass, 1);
		// Ended, so the quota estimate has room for the next one.
		w.tickets.setStatusByUser(id, "cancelled");
	}
});

for (const kind of ["feature", "bug", "refactor"] as const)
	test(`a ${kind} ticket's prompt: another test's failure that also fails on the base, or passes when rerun alone, goes to a followup and the ticket is handed in with no blocker; its own criteria's tests and the ones it broke are fixed first [FOX-191 AC3]`, async () => {
		const { w } = await world();
		const { prompt } = await start(w, kind);
		const others = linesOf(
			prompt,
			/\bbase\b/i,
			/\b(alone|by itself|on its own|re-?run)\b/i,
			/followup/i,
			/\b(no|not|never|without)\b[^.;]*\bblocker\b/i,
			/\bhand(ing)?\b[^.;]*\bin\b/i,
		);
		assert.ok(others.length > 0, "a rule on failures that are not its own");
		assert.ok(
			linesOf(
				prompt,
				/\bcriteri(a|on)\b/i,
				/\bbr(eak|eaks|oke|oken)\b/i,
				/\bfix(ed)?\b/i,
			).length > 0,
			"a rule: its own criteria's tests and the tests it broke are fixed",
		);
	});

test("the daily full test's time comes: the chosen runner runs the whole unit and the whole e2e, with no file arguments [FOX-191 AC6]", async () => {
	daily = new DailyStore(":memory:");
	const store = daily;
	let skew = 0;
	const now = () => Date.now() + skew;
	const { w, ran } = await world({ hub: { daily, now, dailyMs: 100 } });
	const at = Math.ceil(now() / 60_000) * 60_000 + 60_000;
	const set = await fetch(`${w.http}/admin/api/daily`, {
		method: "PUT",
		headers: {
			...(await ownerHeaders()),
			"X-Fox": "1",
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ runner: "nova", time: hhmm(at) }),
	});
	assert.equal(set.status, 200, await set.text());
	skew += at - now() + 2000;
	const rec = await waitFor(() => store.list()[0], "the record", 60_000);
	assert.deepEqual(await ran(), ["unit", "e2e"], "each once, no arguments");
	assert.equal(rec.runner, "nova");
	assert.deepEqual([rec.unit.pass, rec.unit.ok], [1, true]);
	assert.deepEqual([rec.e2e.pass, rec.e2e.ok], [FILES.length, true]);
});

test("a planner's prompt: write no criterion that only a full e2e run can prove [FOX-191 AC7]", async () => {
	const { w } = await world();
	const device = await finishDevice(w);
	const ack = await device.command("session.create", {
		cwd: w.clones.nova,
		prompt: "let us plan",
		planner: true,
	});
	assert.equal(ack.ok, true, ack.error ?? "");
	const { sessionId } = ack.result as { sessionId: string };
	const { argv } = await sessionInitLine(w, "nova", sessionId);
	const prompt = argv[argv.indexOf("--append-system-prompt") + 1];
	assert.ok(
		linesOf(
			prompt,
			/criteri(a|on)/i,
			/\b(full|whole|entire|complete)\b[^.;]*\be2e\b/i,
			/\b(no|not|never|avoid)\b/i,
		).length > 0,
		"a rule against criteria that need the full e2e",
	);
});
