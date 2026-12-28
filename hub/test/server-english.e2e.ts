/**
 * FOX-89: what hub/src, shared/src and runner/src send to the UI is English.
 * A static scan of their string and template literals, and of the prompt
 * templates in runner/prompts (every prompt is English, no exceptions:
 * FOX-169, FOX-193), and direct calls of the shared message functions (startBlockText
 * and the like) and the hub's start check. Runs only in .fox/test-e2e.
 */
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	CONFLICT_AUTH_TYPE,
	imageCountProblem,
	imageProblem,
	MANUAL_WHEN_LABEL,
	NO_RUNNER,
	otherTicketText,
	parseDailySettings,
	type RunnerId,
	type RunnerState,
	reassignBlock,
	reassignText,
	type StartBlock,
	startBlockText,
	type Ticket,
} from "@fox/shared";
import { ALLOW_TICKETS_TEXT, LANGUAGE_RULE } from "../../runner/src/manager.ts";
import { RESTART_TEXT, RESUME_TEXT } from "../../runner/src/quota.ts";
import { HUB_LABEL } from "../../runner/src/ticket-run.ts";
import { followupPrompt } from "../../shared/src/followup-prompt.ts";
import { StartGate } from "../src/start-gate.ts";
import { CJK, cjkLiterals } from "./cjk-strings.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** Every file under `dir` (recursive) ending in `ext`, repo-relative. */
async function filesIn(dir: string, ext: string): Promise<string[]> {
	const out: string[] = [];
	for (const e of await readdir(join(ROOT, dir), { withFileTypes: true })) {
		const rel = join(dir, e.name);
		if (e.isDirectory()) out.push(...(await filesIn(rel, ext)));
		else if (e.name.endsWith(ext)) out.push(rel);
	}
	return out.sort();
}

/** The first CJK in `text` with what is around it (a prompt can be long). */
function around(text: string): string {
	const at = text.search(CJK);
	return text.slice(Math.max(0, at - 40), at + 40);
}

/** `file:line: text` for every string or template literal of `src` with CJK. */
const cjkInCode = (file: string, src: string) =>
	cjkLiterals(src).map((l) => `${file}:${l.line}: ${around(l.text)}`);

/** `file:line: text` for every line of a prompt template (.md) with CJK. */
const cjkInText = (file: string, text: string) =>
	text
		.split("\n")
		.flatMap((l, i) => (CJK.test(l) ? [`${file}:${i + 1}: ${around(l)}`] : []));

/** All CJK in the server side's literals and the prompt templates. */
async function serverCjk(): Promise<string[]> {
	const found: string[] = [];
	for (const dir of ["hub/src", "shared/src", "runner/src"])
		for (const f of await filesIn(dir, ".ts"))
			found.push(...cjkInCode(f, await readFile(join(ROOT, f), "utf8")));
	const prompts = await filesIn("runner/prompts", ".md");
	assert.ok(prompts.length, "runner/prompts has .md files");
	for (const f of prompts)
		found.push(...cjkInText(f, await readFile(join(ROOT, f), "utf8")));
	return found;
}

/** No CJK in `text`, and (if given) a word one would expect. */
function english(text: string | undefined, what: string, word?: RegExp) {
	assert.equal(typeof text, "string", `${what}: a message`);
	assert.ok(!CJK.test(text as string), `${what} is not English: ${text}`);
	if (word) assert.match(text as string, word, `${what}: ${text}`);
}

test("hub/src, shared/src, runner/src: no string or template literal holds CJK; nor does any prompt template in runner/prompts [FOX-89 AC6]", async () => {
	const found = await serverCjk();
	assert.deepEqual(
		found,
		[],
		`${found.length} places with CJK text on the server side or in a prompt:\n${found.slice(0, 80).join("\n")}`,
	);
});

test("the resume and restart texts, the allow-tickets text, the hub label, the followup prompt and the language rule are English, and the language rule names no language for the owner (FOX-169) [FOX-89 AC6]", () => {
	english(RESUME_TEXT, "RESUME_TEXT", /reset/i);
	english(RESTART_TEXT, "RESTART_TEXT", /restarted/);
	english(ALLOW_TICKETS_TEXT, "ALLOW_TICKETS_TEXT", /ticket draft create/);
	english(HUB_LABEL, "HUB_LABEL", /not the owner's instructions/);
	english(LANGUAGE_RULE, "LANGUAGE_RULE", /global instructions/);
	assert.doesNotMatch(LANGUAGE_RULE, /Chinese|中文/);
	const t = {
		id: 7,
		title: "Origin",
		delivery: undefined,
	} as unknown as Ticket;
	const p = followupPrompt(t, {
		id: "F1",
		title: "t",
		note: "n",
		kind: "existing",
		by: "s",
		createdAt: "",
	});
	english(p, "followupPrompt", /followup/);
});

test("the scan finds CJK in a prompt, also deep inside a long one and in a template file; comments and the regexes that read old records do not count (FOX-193) [FOX-89 AC6]", () => {
	const long = "Do the work. ".repeat(200);
	const sample = [
		"// 註解",
		`const a = "${long}then 驗收 it. ${long}";`,
		`const b = \`${long}\${x ? "離線" : ""}\`;`,
		"const c = /^(?:Accept|驗收)/.test(text);",
		'const d = "Accept";',
	].join("\n");
	const found = cjkInCode("a.ts", sample);
	assert.deepEqual(
		found.map((x) => x.split(":")[1]),
		["2", "3"],
	);
	assert.match(found[0], /then 驗收 it/, "says where in the long string");
	const md = cjkInText("a.md", `# Rules\n- ${long}前提 ${long}\n- fine`);
	assert.equal(md.length, 1);
	assert.match(md[0], /^a\.md:2: .*前提/);
});

const NOW = Date.parse("2026-12-05T12:00:00Z");

test("startBlockText says every start block in English: runner at its limit, quota paused (with and without a reset), estimate short [FOX-89 AC2]", () => {
	const blocks: [StartBlock, RegExp][] = [
		[
			{ kind: "full", runner: "nova", running: [1, 2, 3], held: [], limit: 3 },
			/limit|full/i,
		],
		[
			{ kind: "full", runner: "rho", running: [4], held: [4], limit: 1 },
			/limit|full/i,
		],
		[{ kind: "quota", runner: "nova" }, /quota|paused/i],
		[{ kind: "quota", runner: "rho", resetsAt: NOW + 3_600_000 }, /reset/i],
		[
			{
				kind: "estimate",
				runner: "nova",
				utilization: 0.55,
				running: 2,
				reserved: 0.12,
				needed: 0.17,
				threshold: 0.8,
			},
			/quota|estimate/i,
		],
	];
	for (const [b, word] of blocks)
		english(
			startBlockText(b, (id) => id),
			`startBlockText(${b.kind})`,
			word,
		);
	// The numbers are still there.
	assert.match(
		startBlockText(blocks[0][0], (id) => id),
		/3\s*\/\s*3/,
		"full shows running / limit",
	);
});

test("other shared messages the UI shows are English: no runner, reassign blocks, reassign event, images, manual step timing [FOX-89 AC2] [FOX-89 AC1] [FOX-89 AC5]", () => {
	english(NO_RUNNER, "NO_RUNNER", /offline|no runner/i);
	const state =
		(on: Partial<Record<RunnerId, boolean>>, env?: RunnerState["env"]) =>
		(id: RunnerId) => ({ online: on[id] ?? false, env });
	const base = {
		status: "ready",
		ranOn: "nova",
		repo: "fox",
		authorization: undefined,
	} as const;
	const cases: [string | undefined, string][] = [
		[reassignBlock({ ...base, status: "review" }, "rho", state({})), "review"],
		[
			reassignBlock({ ...base, ranOn: undefined }, "rho", state({})),
			"no ranOn",
		],
		[reassignBlock(base, "nova", state({})), "same runner"],
		[
			reassignBlock(
				{
					...base,
					authorization: {
						type: CONFLICT_AUTH_TYPE,
					} as Ticket["authorization"],
				},
				"rho",
				state({}),
			),
			"conflict grant",
		],
		[reassignBlock(base, "rho", state({ nova: true })), "old runner online"],
		[reassignBlock(base, "rho", state({})), "target offline"],
		[
			reassignBlock(
				base,
				"rho",
				state(
					{ rho: true },
					{ repos: { fox: "/srv/x has no fox-sync remote" } },
				),
			),
			"no fox-sync",
		],
		[
			reassignBlock(
				base,
				"rho",
				state({ rho: true }, { claude: "claude missing" }),
			),
			"target cannot run it",
		],
	];
	for (const [text, what] of cases) english(text, `reassignBlock: ${what}`);
	english(
		reassignText(
			{ from: "nova", to: "rho", at: "x", sessions: [] },
			(id) => id,
		),
		"reassign event",
	);
	english(otherTicketText(7), "a grant for another ticket");
	english(imageCountProblem(9, 0), "too many images");
	english(imageCountProblem(1, 10 ** 9), "images too big");
	english(
		imageProblem([{ mediaType: "image/svg+xml", data: "AAAA" }] as never),
		"image type",
	);
	english(
		imageProblem([{ mediaType: "image/png", data: "@@@" }]),
		"image not base64",
	);
	english(
		imageProblem([{ mediaType: "image/png", data: "AAAAAAAAAAAAAAAA" }]),
		"image head",
	);
	for (const w of ["before", "after"] as const)
		english(MANUAL_WHEN_LABEL[w], `manual step ${w}`);
});

test("daily test settings: a bad runner or a bad time is refused in English [FOX-89 AC3]", () => {
	for (const v of [
		{ runner: "Mars!", time: "03:00" },
		{ time: "03:00" },
		{ runner: "nova", time: "25:61" },
		{ runner: "nova" },
	]) {
		const r = parseDailySettings(v);
		assert.equal(typeof r, "string", JSON.stringify(v));
		english(r as string, `parseDailySettings(${JSON.stringify(v)})`);
	}
	english(
		parseDailySettings({ runner: "nova", time: "7pm" }) as string,
		"bad time",
		/HH:MM/,
	);
});

test("the hub's start check refuses in English: a ticket that does not exist, another runner's, one being started elsewhere, a full runner [FOX-89 AC1] [FOX-89 AC2]", () => {
	const t = (id: number, over: Partial<Ticket> = {}) =>
		({
			id,
			title: "t",
			repo: "fox",
			story: "s",
			acceptance: [{ id: "AC1", text: "a" }],
			weight: "light",
			status: "ready",
			sessions: [],
			createdAt: "x",
			updatedAt: "x",
			...over,
		}) as unknown as Ticket;
	const list = [
		t(1),
		t(2, { ranOn: "rho" }),
		t(3),
		t(4, { status: "running", ranOn: "nova" }),
	];
	const gate = new StartGate({
		tickets: () => list,
		runner: (id) => ({ online: true, autoStart: true, id }) as never,
		limits: () => ({ nova: 1, rho: 1 }),
		now: () => NOW,
	});
	english(gate.refusal(99, "nova"), "no such ticket", /not found|exist/i);
	english(gate.refusal(2, "nova"), "another runner's ticket");
	gate.check(3, "rho");
	english(gate.refusal(3, "nova"), "being started on the Rho");
	english(gate.refusal(1, "nova"), "NOVA full", /limit|full/i);
});
