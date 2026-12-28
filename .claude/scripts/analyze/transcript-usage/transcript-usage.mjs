#!/usr/bin/env node
// Transcript usage (FOX-114): where a claude session's context goes. Plain
// node, no packages; reads local files only and sends nothing anywhere.
//
//   node .claude/scripts/analyze/transcript-usage/transcript-usage.mjs \
//     [--json] [--projects DIR] <transcript.jsonl | session-id>...
//
// Each argument is a transcript file (~/.claude/projects/<dir>/<id>.jsonl,
// or a runner's stream-json sessions/<id>/out.jsonl) or a session id,
// looked up as DIR/*/<id>.jsonl (DIR default ~/.claude/projects). Prefer
// the transcript: out.jsonl's assistant events carry the usage of the
// response's start, so its turns, contexts and input / cache counts are
// right but its output tokens are far too low (and an advisor response's
// later requests are missing from its cache counts).
// Subagent lines (isSidechain, or a parent_tool_use_id) are skipped: they
// do not fill the session's own context.
//
// It prints, summed over all files:
//  - characters of tool_result content per kind: the name of the tool_use
//    it answers, except a Bash call whose command runs `ticket test` (its
//    own kind); a result whose tool_use is not in the file is `unknown`;
//  - each turn (one API response: a distinct message.id with a usage; the
//    last line of an id wins) with input, cache write, cache read, output
//    (as billed: an advisor call's several requests summed) and context
//    (= input + cache write + cache read of its first request, what the
//    runner's peakContext counts);
//  - per file and overall: turns and peak context, and token totals.
// --json prints {files, categories, turns, sessions, totals}; else a text
// report. Exit 2 on a usage error or a file it cannot read.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function usage(msg) {
	console.error(
		`${msg}\nusage: transcript-usage.mjs [--json] [--projects DIR] <transcript.jsonl | session-id>...`,
	);
	process.exit(2);
}

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A session id's transcript under the projects dir, else the argument as a path. */
function resolveFile(arg, projects) {
	if (!SESSION_ID.test(arg)) return arg;
	for (const d of readdirSync(projects, { withFileTypes: true })) {
		if (!d.isDirectory()) continue;
		const f = join(projects, d.name, `${arg}.jsonl`);
		if (existsSync(f)) return f;
	}
	usage(`no transcript for session ${arg} under ${projects}`);
}

/** Characters of a tool_result's content: a string, or its text blocks. */
function resultChars(content) {
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;
	let n = 0;
	for (const b of content)
		if (b?.type === "text" && typeof b.text === "string") n += b.text.length;
	return n;
}

/** The kind a tool_use's result counts under. */
function kindOf(use) {
	const cmd = use.input?.command;
	if (use.name === "Bash" && typeof cmd === "string" && cmd.includes("ticket test"))
		return "ticket test";
	return String(use.name);
}

const num = (n) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0);

/** One file: its turns (in order) and characters per kind. */
function analyze(file) {
	let text;
	try {
		text = readFileSync(file, "utf8");
	} catch (e) {
		usage(`cannot read ${file}: ${e.message}`);
	}
	const kinds = new Map(); // tool_use id → kind
	const categories = {};
	const turns = new Map(); // message id → usage row
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		let o;
		try {
			o = JSON.parse(line);
		} catch {
			continue;
		}
		if (o.isSidechain || o.parent_tool_use_id) continue;
		const content = o.message?.content;
		if (o.type === "assistant") {
			if (Array.isArray(content))
				for (const b of content)
					if (b?.type === "tool_use") kinds.set(b.id, kindOf(b));
			const u = o.message?.usage;
			const id = o.message?.id;
			// claude's own messages (model <synthetic>) are no API response.
			if (!u || typeof id !== "string") continue;
			if (String(o.message?.model ?? "").startsWith("<")) continue;
			const row = {
				input: num(u.input_tokens),
				cacheWrite: num(u.cache_creation_input_tokens),
				cacheRead: num(u.cache_read_input_tokens),
				output: num(u.output_tokens),
			};
			// An advisor call makes one response several requests; the
			// transcript's usage sums them in `iterations`. The context is
			// the first request's, as the runner sees it in out.jsonl.
			const first = Array.isArray(u.iterations)
				? u.iterations.find((i) => i?.type === "message")
				: undefined;
			const c = first ?? u;
			row.context =
				num(c.input_tokens) +
				num(c.cache_creation_input_tokens) +
				num(c.cache_read_input_tokens);
			turns.set(id, row);
		} else if (o.type === "user" && Array.isArray(content)) {
			for (const b of content) {
				if (b?.type !== "tool_result") continue;
				const k = kinds.get(b.tool_use_id) ?? "unknown";
				categories[k] = (categories[k] ?? 0) + resultChars(b.content);
			}
		}
	}
	return { turns: [...turns.values()], categories };
}

function report(files) {
	const out = {
		files: files.length,
		categories: {},
		turns: [],
		sessions: [],
		totals: { turns: 0, peakContext: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0 },
	};
	for (const file of files) {
		const a = analyze(file);
		for (const [k, n] of Object.entries(a.categories))
			out.categories[k] = (out.categories[k] ?? 0) + n;
		let peak = 0;
		a.turns.forEach((t, i) => {
			out.turns.push({
				file,
				turn: i + 1,
				input: t.input,
				cacheWrite: t.cacheWrite,
				cacheRead: t.cacheRead,
				output: t.output,
				context: t.context,
			});
			peak = Math.max(peak, t.context);
			for (const k of ["input", "cacheWrite", "cacheRead", "output"]) out.totals[k] += t[k];
		});
		out.sessions.push({ file, turns: a.turns.length, peakContext: peak });
		out.totals.turns += a.turns.length;
		out.totals.peakContext = Math.max(out.totals.peakContext, peak);
	}
	return out;
}

const fmt = (n) => n.toLocaleString("en-US");

function text(r) {
	const lines = [`files: ${r.files}`, "", "tool_result characters by kind:"];
	const cats = Object.entries(r.categories).sort((a, b) => b[1] - a[1]);
	const all = cats.reduce((a, [, n]) => a + n, 0);
	for (const [k, n] of cats)
		lines.push(`  ${k.padEnd(20)} ${fmt(n).padStart(14)}  ${all ? ((n / all) * 100).toFixed(1) : "0.0"}%`);
	lines.push("", "turns (input / cache write / cache read / output → context):");
	let last;
	for (const t of r.turns) {
		if (t.file !== last) lines.push(`  ${(last = t.file)}`);
		lines.push(
			`    ${String(t.turn).padStart(4)}  ${fmt(t.input)} / ${fmt(t.cacheWrite)} / ${fmt(t.cacheRead)} / ${fmt(t.output)} → ${fmt(t.context)}`,
		);
	}
	lines.push("", "sessions:");
	for (const s of r.sessions)
		lines.push(`  ${s.file}: ${fmt(s.turns)} turns, peak context ${fmt(s.peakContext)}`);
	const t = r.totals;
	lines.push(
		"",
		`totals: ${fmt(t.turns)} turns, peak context ${fmt(t.peakContext)}, input ${fmt(t.input)}, cache write ${fmt(t.cacheWrite)}, cache read ${fmt(t.cacheRead)}, output ${fmt(t.output)}`,
	);
	return lines.join("\n");
}

const args = process.argv.slice(2);
let json = false;
let projects = join(homedir(), ".claude", "projects");
const inputs = [];
for (let i = 0; i < args.length; i++) {
	if (args[i] === "--json") json = true;
	else if (args[i] === "--projects") {
		projects = args[++i];
		if (!projects) usage("--projects needs a directory");
	} else if (args[i].startsWith("--")) usage(`unknown option ${args[i]}`);
	else inputs.push(args[i]);
}
if (!inputs.length) usage("no transcript given");
const r = report(inputs.map((a) => resolveFile(a, projects)));
console.log(json ? JSON.stringify(r) : text(r));
