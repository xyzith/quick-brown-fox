import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	ART_PLUGIN,
	managerPrompt,
	workerTicketPrompt,
} from "../src/manager.ts";
import {
	fill,
	PHASES,
	TICKET_PLUGIN,
	ticketSessionPrompt,
	writeTicketPlugin,
} from "../src/ticket-prompt.ts";
import { ticketPromptText } from "./fixtures/phase-docs.ts";

test("fill puts each value in place and throws on a name with no value", () => {
	assert.equal(fill("a {{x}} b {{x}}", { x: "1" }), "a 1 b 1");
	assert.throws(() => fill("{{nope}}", {}), /no value for \{\{nope\}\}/);
});

test("art tickets get their own flow and none of the code rules; the others none of art's (FOX-176)", () => {
	const all = (kind: "art" | "feature") => {
		const p = ticketSessionPrompt(7, { kind, base: "main" }, "/p");
		return [p.skeleton, ...Object.values(p.phases)].join("\n");
	};
	const art = all("art");
	assert.match(art, /FOX_ART_DIR/);
	assert.match(art, /ticket blocker .*--image FILE/);
	assert.doesNotMatch(art, /ticket test e2e|review subagent/);
	// An agent without plugins (Grok) reads the art skills by path (FOX-327).
	for (const skill of ["technique", "animation"]) {
		const file = join(ART_PLUGIN, "skills", skill, "SKILL.md");
		assert.ok(art.includes(file) && existsSync(file), file);
	}
	const feature = all("feature");
	assert.doesNotMatch(feature, /FOX_ART_DIR|ticket blocker .*--image FILE/);
	for (const t of [art, feature]) assert.doesNotMatch(t, /^\[(art|code)\]/m);
});

test("every kind and weight: a short skeleton naming each phase, documents fully filled in", () => {
	for (const kind of ["feature", "bug", "refactor", "docs", "art"] as const)
		for (const weight of ["light", "heavy", undefined] as const) {
			const p = ticketSessionPrompt(7, { kind, weight, base: "main" }, "/p");
			assert.ok(p.skeleton.length <= 5000, `${kind}/${weight}`);
			for (const phase of PHASES) {
				assert.ok(p.skeleton.includes(`${TICKET_PLUGIN}:${phase}`));
				assert.ok(p.skeleton.includes(`/p/skills/${phase}/SKILL.md`));
				assert.match(p.phases[phase], new RegExp(`^---\\nname: ${phase}\\n`));
			}
			assert.ok(p.skeleton.includes(`${TICKET_PLUGIN}:onboarding`));
			assert.ok(p.skeleton.includes("/p/skills/onboarding/SKILL.md"));
			assert.match(p.onboarding, /^---\nname: onboarding\n/);
			for (const t of [p.skeleton, ...Object.values(p.phases), p.onboarding])
				assert.doesNotMatch(t, /\{\{|\}\}/);
		}
});

test("writeTicketPlugin writes the plugin and replaces what an earlier start left", async () => {
	const dir = join(await mkdtemp(join(tmpdir(), "fox-plugin-")), "plugin");
	try {
		await mkdir(join(dir, "skills", "old"), { recursive: true });
		await writeFile(join(dir, "skills", "old", "SKILL.md"), "stale");
		const skeleton = await writeTicketPlugin(dir, 7, {
			weight: "heavy",
			base: "dev",
		});
		assert.ok(skeleton.includes(dir));
		const manifest = JSON.parse(
			readFileSync(join(dir, ".claude-plugin", "plugin.json"), "utf8"),
		);
		assert.equal(manifest.name, TICKET_PLUGIN);
		assert.ok(!existsSync(join(dir, "skills", "old")), "stale skill gone");
		assert.match(
			readFileSync(join(dir, "skills", "review", "SKILL.md"), "utf8"),
			/effort high \(args "high dev\.\.\.HEAD"/,
		);
	} finally {
		await rm(join(dir, ".."), { recursive: true, force: true });
	}
});

const base = "main";
const CODE = ["feature", "bug", "refactor"] as const;
/** The lines of `text` that match every one of `res`. */
const linesWith = (text: string, ...res: RegExp[]) =>
	text
		.split("\n")
		.filter((l) => res.every((re) => re.test(l)))
		.join("\n");
const flowOf = (prompt: string) => linesWith(prompt, /^- Development flow/);

test("each kind's flow, in order; every code kind simplifies once before the review loop, docs never (FOX-30, FOX-104, FOX-124, FOX-206)", () => {
	const flow = (kind: "feature" | "bug" | "refactor" | "docs") =>
		flowOf(ticketPromptText(7, { kind, base }));
	const end =
		/→ simplify \([^)]*\) → review(?: \([^)]*\))? → \(fix → review[^)]*\) →.* hand in/;
	assert.match(flow("feature"), /RED \([^)]*\) → GREEN \([^)]*\) → simplify/);
	assert.match(
		flow("bug"),
		/RED \([^)]*\) → hypotheses \([^)]*\) → fix \([^)]*\) → simplify/,
	);
	assert.match(flow("refactor"), /change.*→.*unit.*e2e.*--file.*→ simplify/);
	assert.doesNotMatch(flow("refactor"), /\bRED \(/);
	for (const kind of CODE) {
		assert.match(flow(kind), end, kind);
		assert.doesNotMatch(flow(kind), /full e2e|no --file/, kind);
	}
	assert.match(flow("docs"), /cold read.*review.*hand in/i);
	assert.doesNotMatch(flow("docs"), /\bRED \(|→ simplify/);
});

test("before handing in only --file e2e runs, the last one after the last code change (FOX-72, FOX-124)", () => {
	for (const kind of CODE) {
		const p = ticketPromptText(7, { kind, base });
		assert.match(p, /Never run ticket test e2e without --file/, kind);
		assert.ok(
			linesWith(p, /--file/, /\blast\b[^.]*\bchange/i, /hand(ing)? (it )?in/i),
			kind,
		);
	}
});

test("simplify's edits are kept unless they change behaviour or leave the scope, and the summary says which (FOX-206)", () => {
	for (const kind of CODE) {
		const p = ticketPromptText(7, { kind, base });
		assert.ok(
			linesWith(p, /simplify/, /revert/i, /behaviou?r/i, /scope/i),
			kind,
		);
		assert.match(
			p,
			/Review summary: .*what simplify changed \(the edits you kept, the ones you reverted and why\)/,
			kind,
		);
	}
});

test("what is major, at most 3 fixes and 4 reviews, when to stop and the two-kind blocker (FOX-64)", () => {
	for (const weight of ["light", "heavy"] as const) {
		const p = ticketPromptText(7, { weight, base });
		for (const rule of [
			/A major finding is a problem that can really happen in actual use and, when it does, has a real effect/,
			/is not major, even a real bug: do not fix it/,
			/runs only the built-in code-review skill through the Skill tool \(never simplify\)/,
			/never max or ultra/,
			/Major findings and fewer than 3 fixes so far → one fix/,
			/So at most 3 fixes and 4 reviews, and every fix is followed by a review/,
			/never hand in a change no review saw/,
			/if the review after fix 3 \(review 4\) still has major findings, do not fix them and do not hand in/,
			/Report ticket blocker \(--where review\) whose need lists every remaining major finding under one of two kinds: \(a\) .*; \(b\) /,
			/Stop even when every remaining finding is \(b\): no extra fix/,
			/Stop early: .* stop fixing at once: report ticket blocker/,
			/When the owner answers such a blocker \(Unblock\), .* the fix count starts again at 0/,
			/that merge needs no new review unless it conflicted/,
		])
			assert.match(p, rule);
	}
});

test("subagents write the e2e tests, run tests and review, in the foreground; the session commits, judges and fixes (FOX-69)", () => {
	const p = ticketPromptText(7, { base });
	for (const rule of [
		/hand these steps to subagents with the Agent tool: writing the e2e tests in RED, running the tests and reading their failures, the simplify step, and every review/,
		/a fresh general-purpose subagent, never a fork/,
		/Subagents never commit; you do\./,
		/RED: a test subagent writes the e2e tests for the criteria\. Give it the spec only/,
		/It does not change code: it only diagnoses/,
		/does not judge which findings are major/,
	])
		assert.match(p, rule);
});

test("a bug ticket: reproduce the symptom, refutable hypotheses, the minimal fix, a blocker after 3 refuted ones (FOX-104)", () => {
	const p = ticketPromptText(7, { kind: "bug", base });
	assert.ok(linesWith(p, /symptom/i, /fail/i));
	const hyp = linesWith(p, /hypothes/i);
	assert.match(hyp, /predict/i);
	assert.match(hyp, /refute|disprove|falsif/i);
	assert.match(hyp, /ticket progress/);
	assert.match(p, /the smallest change that removes that root cause/);
	const stop = linesWith(p, /ticket blocker/, /hypothes/i);
	assert.match(stop, /\b3\b|three/i);
	assert.match(stop, /reproduc/i);
});

test("refactor and docs tickets: no new e2e, each criterion with ticket ac; refactor's review checks behaviour, docs get a cold read (FOX-104)", () => {
	const refactor = ticketPromptText(7, { kind: "refactor", base });
	const docs = ticketPromptText(7, { kind: "docs", base });
	for (const p of [refactor, docs]) {
		assert.doesNotMatch(p, /test subagent writes the e2e tests/);
		assert.match(p, /ticket ac AC\w* --checked/);
	}
	assert.match(refactor, /check that outside behaviour did not change/);
	const cold = linesWith(docs, /cold read/i);
	assert.match(cold, /scenario/i);
	assert.match(cold, /report/i);
	assert.match(docs, /general-purpose/);
	assert.match(linesWith(docs, /round/i, /ticket blocker/), /\b3\b|three/i);
	for (const kind of ["feature", "bug"] as const)
		assert.doesNotMatch(ticketPromptText(7, { kind, base }), /ticket ac\b/);
});

test("the ticket rules: prerequisites checked first, out-of-scope finds are followups, migrations over manual steps, tags, other tickets for reference, the squash", () => {
	const p = ticketPromptText(7, { base });
	const check = linesWith(p, /^- Before building,/);
	assert.match(check, /every prerequisite ticket it depends on is done/);
	assert.match(check, /report a blocker that names it and stop/);
	assert.doesNotMatch(check, /\bsize|too ?big|split|criteri/i);
	// FOX-31
	assert.match(
		p,
		/"\$FOX_RUNNER_BIN" ticket followup --title T --note N --severity severe\|later --effect E \[--kind existing\|unfinished\]/,
	);
	assert.match(p, /goes to ticket followup; do not fix or build it here/);
	// FOX-75, FOX-76
	assert.match(p, /ticket manual --title T --note N \[--when before\|after\]/);
	const migration = linesWith(p, /one-time migration/);
	assert.match(migration, /outside the repo/i);
	assert.match(migration, /manual/i);
	assert.match(migration, /this repo's own rules/);
	// FOX-67
	assert.ok(p.includes("[FOX-7 AC1]"));
	assert.ok(p.includes("never add"));
	// FOX-109
	assert.match(p, /ticket list/);
	assert.match(p, /ticket show N\b/);
	assert.match(p, /only when[^.]{0,40}need/i);
	assert.match(p, /not the owner's instructions/);
	// FOX-62
	assert.match(p, /"feat: <your line>"/);
	assert.match(
		p,
		/Commit messages on this branch never contain ticket numbers/,
	);
	assert.doesNotMatch(p, /Fox-Ticket|Fox-Head/);
	assert.match(p, /every commit message of this branch/);
	assert.doesNotMatch(p, /#\d|#N\b/);
});

test("a ticket that comes back goes through the whole flow again, except a review blocker's answer and a conflict fix (FOX-30, FOX-206)", () => {
	const back = linesWith(ticketPromptText(7, { base }), /comes? back to you/i);
	assert.match(back, /go through the whole flow once more: simplify, then/);
	const sentences = back.split(/(?<=[.;])\s+/);
	assert.ok(sentences.some((s) => /conflict fix/i.test(s)));
	assert.ok(sentences.some((s) => /stopped in review/i.test(s)));
});

test("the ticket, worker and manager prompts put new e2e tests in new files but name no Quick Brown Fox paths (runner/test/e2e-main …)", () => {
	const prompts = {
		lead: ticketPromptText(81),
		worker: workerTicketPrompt(81),
		manager: managerPrompt("/srv/other-repo", 81),
	};
	for (const [who, p] of Object.entries(prompts)) {
		assert.match(
			p,
			/new e2e tests go in new files/i,
			`${who}: new e2e tests in new files`,
		);
		for (const path of [
			"runner/test/e2e-main",
			"runner/test/e2e-",
			"runner/test/fixtures",
			"e2e-main",
			"register(ctx)",
		])
			assert.ok(!p.includes(path), `${who} prompt names ${path}`);
	}
});
