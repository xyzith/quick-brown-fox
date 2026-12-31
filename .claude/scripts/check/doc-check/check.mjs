#!/usr/bin/env node
// Doc check (FOX-58): where the repo's AI docs may live, by AGENTS.md's
// 「文件規範」. Plain node, no packages, no judgement: only what a script can
// decide.
//
//   node .claude/scripts/check/doc-check/check.mjs [--repo DIR] [--moved-from REV]
//
// Checks the repo's .md files (tracked, plus untracked ones git does not
// ignore for the content checks; a scratch note is not flagged for where it
// is until it is tracked):
//  - only AGENTS.md, README.md and README.zh-TW.md (root), .claude/rules/**, .claude/skills/<name>/** and
//    .claude/refs/** may hold a tracked one, and art/ its style and character
//    settings (FOX-289) and how to make a sprite animation (FOX-294), or bend one picture (FOX-310),
//    and lore/ the background knowledge (FOX-304);
//  - every rule has a non-empty `paths:` in its frontmatter, and each of
//    its entries without a `*` is a file in the repo (FOX-127; globs are not
//    checked);
//  - every folder in .claude/skills has a SKILL.md whose frontmatter has a
//    name and a description of at most 200 characters;
//  - every ref is named by path in AGENTS.md, a rule or a skill, and every
//    `.claude/…` path a doc names exists.
// --moved-from REV (stage moves first: git sees an unstaged mv as a delete)
// also lists each sentence of REV's AGENTS.md and .claude/ docs (FOX-113;
// frontmatter left out) that is found neither in AGENTS.md nor in a .claude/
// doc now (whitespace, list and heading marks ignored; paths of files git
// sees renamed since REV are read as their new paths).
//
// Prints one line per problem (file: reason). Exit 0 when there is none, 1
// when there are, 2 on a usage or git error.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const DESCRIPTION_MAX = 200;

function git(repo, args) {
	return execFileSync("git", ["-C", repo, ...args], {
		encoding: "utf8",
		maxBuffer: 64 << 20,
		stdio: ["ignore", "pipe", "pipe"],
	});
}

/** Tracked and not-ignored untracked files that exist, repo-relative. */
export function repoFiles(repo) {
	const out = git(repo, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
	return [...new Set(out.split("\0").filter(Boolean))]
		.filter((f) => existsSync(join(repo, f)))
		.sort();
}

/** Where a .md may live, or undefined when nowhere. */
function docKind(file) {
	if (file === "AGENTS.md") return "agents";
	// FOX-281, FOX-287: for people, not AI docs; their content is not checked.
	if (file === "README.md" || file === "README.zh-TW.md") return "readme";
	// Folder names as Claude Code reads them (lower case); any case for .md.
	if (/^\.claude\/rules\/.+\.[mM][dD]$/.test(file)) return "rule";
	if (/^\.claude\/skills\/[^/]+\/.+\.[mM][dD]$/.test(file)) return "skill";
	if (/^\.claude\/refs\/.+\.[mM][dD]$/.test(file)) return "ref";
	// FOX-116: the runner's prompt templates, which it fills in for sessions.
	if (/^runner\/prompts\/.+\.[mM][dD]$/.test(file)) return "prompt";
	// FOX-289, FOX-294, FOX-341: the art settings and process, read by whoever draws.
	if (/^art\/(?:style|sprite-animation|mesh-warp|motion|characters\/[^/]+\/setting)\.md$/.test(file)) return "art";
	// FOX-304: background knowledge (characters, world, glossary).
	if (/^lore\/.+\.[mM][dD]$/.test(file)) return "lore";
	return undefined;
}

/**
 * The frontmatter's top-level keys: a scalar (quotes removed, folded and
 * literal blocks joined) or a list ("- x" items, or an inline [a, b]).
 * undefined when the file has no frontmatter.
 */
export function frontmatter(text) {
	const m = /^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(\r?\n|$)/.exec(text);
	if (!m) return undefined;
	const fm = {};
	const lines = (m[1] ?? "").split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const kv = /^([A-Za-z_][\w-]*):(.*)$/.exec(lines[i]);
		if (!kv) continue;
		const key = kv[1];
		let raw = uncomment(kv[2]);
		// A flow list over several lines: [ … ] up to its closing bracket.
		if (raw.startsWith("[") && !raw.includes("]"))
			while (i + 1 < lines.length && !raw.includes("]")) raw += ` ${uncomment(lines[++i])}`;
		const block = [];
		while (i + 1 < lines.length && (/^\s|^-|^#/.test(lines[i + 1]) || lines[i + 1] === ""))
			block.push(lines[++i]);
		if (/^[>|](?:[1-9][-+]?|[-+][1-9]?)?$/.test(raw)) {
			fm[key] = block
				.map((l) => l.trim())
				.filter(Boolean)
				.join(raw[0] === ">" ? " " : "\n");
			continue;
		}
		const items = block.map(uncomment).filter(Boolean);
		if (raw === "" && items.length && items.every((l) => l.startsWith("-")))
			fm[key] = items.map((l) => unquote(l.slice(1).trim())).filter(Boolean);
		else if (raw.startsWith("["))
			fm[key] = raw
				.slice(1, raw.includes("]") ? raw.indexOf("]") : undefined)
				.split(",")
				.map((s) => unquote(s.trim()))
				.filter(Boolean);
		else fm[key] = unquote([raw, ...items].join(" ").trim());
	}
	return fm;
}

/** A YAML line without its `# comment` (a # at the start or after a blank, outside quotes), trimmed. */
function uncomment(line) {
	let quote = "";
	for (let i = 0; i < line.length; i++) {
		const c = line[i];
		if (quote) {
			if (c === quote) quote = "";
		} else if (c === '"' || c === "'") quote = c;
		else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i).trim();
	}
	return line.trim();
}

function unquote(s) {
	const q = /^(["'])(.*)\1$/s.exec(s);
	return q ? q[2] : s;
}

const nonEmpty = (v) =>
	Array.isArray(v) ? v.length > 0 : typeof v === "string" && !["", "~", "null", "{}", "false"].includes(v.toLowerCase());

/**
 * `.claude/…` paths a doc names, as written (trailing dots and slashes off).
 * Not ones inside another path (`~/.claude/…`), nor patterns with a
 * placeholder or glob in them (`.claude/skills/<名稱>/`, `…/**`).
 */
export function claudePaths(text) {
	const out = new Set();
	// A path runs to a blank, quote, bracket or punctuation, so non-ASCII names
	// count too; a `*` right after a folder is a glob, after a name markup.
	for (const m of text.matchAll(
		/(?<![\w~./-])(?:\.\/)?\.claude\/(?=([^\s`'"()<>[\]{}*、。，「」『』（）：；！？…|,;:?!#]*))\1(?![<…{])/g,
	)) {
		if (text[m.index + m[0].length] === "*" && m[0].endsWith("/")) continue;
		const p = m[0]
			.replace(/^\.\//, "")
			// Prose glued on after a file name: 「見 .claude/rules/web.md的規則」.
			.replace(/(\.(?:md|mjs|js|ts|json|sh|css|txt))[^\x00-\x7F].*$/, "$1")
			.replace(/[./]+$/, "");
		if (p !== ".claude") out.add(p);
	}
	return [...out];
}

export function checkDocs(repo, files = repoFiles(repo)) {
	const problems = [];
	const say = (file, reason) => problems.push(`${file}: ${reason}`);
	const texts = new Map();
	const read = (f) => {
		if (!texts.has(f)) texts.set(f, readFileSync(join(repo, f), "utf8"));
		return texts.get(f);
	};
	const docs = files.filter((f) => /\.md$/i.test(f));
	const ofKind = (...kinds) => docs.filter((d) => kinds.includes(docKind(d)));
	const fileSet = new Set(files);

	const tracked = new Set(git(repo, ["ls-files", "-z", "--cached"]).split("\0"));
	for (const f of docs)
		if (!docKind(f) && tracked.has(f))
			say(
				f,
				"AI 文件不能放在這裡：.md 只能放在根目錄 AGENTS.md（與給人看的 README.md、README.zh-TW.md）、.claude/rules/、.claude/skills/<名稱>/、.claude/refs/、runner/prompts/、art/（限定的幾種）、lore/（見 AGENTS.md「文件規範」）",
			);

	for (const f of ofKind("rule")) {
		const fm = frontmatter(read(f));
		if (!fm) say(f, "rule 沒有 frontmatter：要有非空的 paths:");
		else if (!nonEmpty(fm.paths)) say(f, "rule 的 frontmatter 沒有 paths: 或 paths: 是空的");
		else
			for (const p of [fm.paths].flat())
				if (!p.includes("*") && !fileSet.has(p)) say(f, `paths: 列的 ${p} 不是 repo 裡的檔案`);
	}

	const skills = new Set(files.map((f) => /^\.claude\/skills\/([^/]+)\//.exec(f)?.[1]).filter(Boolean));
	for (const name of [...skills].sort()) {
		const f = `.claude/skills/${name}/SKILL.md`;
		if (!docs.includes(f)) {
			say(`.claude/skills/${name}`, `skill ${name} 沒有 SKILL.md`);
			continue;
		}
		const fm = frontmatter(read(f));
		if (!fm) {
			say(f, `skill ${name} 沒有 frontmatter（要有 name 與 description）`);
			continue;
		}
		if (!nonEmpty(fm.name)) say(f, `skill ${name} 的 frontmatter 沒有 name`);
		if (!nonEmpty(fm.description)) say(f, `skill ${name} 的 frontmatter 沒有 description`);
		else {
			const n = [...String(fm.description)].length;
			if (n > DESCRIPTION_MAX)
				say(f, `skill ${name} 的 description 有 ${n} 字元，最多 ${DESCRIPTION_MAX}`);
		}
	}

	// A path is there when git sees it (a file or a folder of one); an ignored
	// path (a local file like settings.local.json) cannot be checked.
	const inRepo = new Set(files.flatMap((f) => f.split("/").map((_, i, a) => a.slice(0, i + 1).join("/"))));
	const ignored = (p) => {
		try {
			git(repo, ["check-ignore", "-q", "--no-index", p]);
			return true;
		} catch {
			return false;
		}
	};
	const mentions = new Map(ofKind("agents", "rule", "skill", "ref").map((d) => [d, claudePaths(read(d))]));
	const named = new Set(ofKind("agents", "rule", "skill").flatMap((d) => mentions.get(d)));
	for (const f of ofKind("ref"))
		if (!named.has(f)) say(f, "ref 沒有被 AGENTS.md、任何 rule 或 skill 以路徑提到");

	for (const [d, paths] of mentions)
		for (const p of paths) if (!inRepo.has(p) && !ignored(p)) say(d, `提到的 ${p} 不存在`);

	return problems;
}

/** One line of markdown without its list, heading or quote marks. */
function unmark(line) {
	return line
		.trim()
		.replace(/^(?:>\s*)+/, "")
		.replace(/^#{1,6}\s+/, "")
		.replace(/^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, "");
}

/** Whitespace and marks folded: the text a sentence is searched in. */
export function flatten(text) {
	return text
		.split(/\r?\n/)
		.map(unmark)
		.filter(Boolean)
		.join(" ")
		.replace(/\s+/g, " ");
}

/**
 * Sentences of a markdown text: each paragraph or list item, cut after
 * 。！？ and after . ! ? followed by a space.
 */
export function sentences(text) {
	const units = [];
	let cur = [];
	const flush = () => {
		for (const s of cur.join(" ").replace(/\s+/g, " ").split(/(?<=[。！？])|(?<=[.!?])\s+/u))
			if (s.trim()) units.push(s.trim());
		cur = [];
	};
	for (const line of text.split(/\r?\n/)) {
		if (line.trim() === "" || /^\s*(?:[-*+]|\d+[.)])\s|^\s*#{1,6}\s|^\s*\|/.test(line)) flush();
		if (line.trim() !== "") cur.push(unmark(line));
		// A heading is a unit of its own.
		if (/^\s*#{1,6}\s/.test(line)) flush();
	}
	flush();
	return units;
}

/** old → new path pairs for files git sees renamed between REV and now. */
function renames(repo, rev) {
	const out = git(repo, ["diff", "-z", "--find-renames", "--name-status", rev, "--"]);
	const parts = out.split("\0");
	const pairs = new Map();
	const folders = new Map();
	// A status, then two paths for a rename (no copies asked for), one for the rest.
	for (let i = 0; i < parts.length && parts[i]; ) {
		if (!parts[i].startsWith("R")) {
			i += 2;
			continue;
		}
		const from = parts[i + 1];
		const to = parts[i + 2];
		i += 3;
		pairs.set(from, to);
		// The folder too, when only the folder above the common tail moved.
		const a = from.split("/");
		const b = to.split("/");
		let popped = 0;
		while (a.length > 1 && b.length > 1 && a.at(-1) === b.at(-1)) {
			a.pop();
			b.pop();
			popped++;
		}
		const dir = `${a.join("/")}/`;
		const to2 = `${b.join("/")}/`;
		if (popped && dir !== to2) folders.set(dir, folders.has(dir) && folders.get(dir) !== to2 ? null : to2);
	}
	// A folder maps only when every file it held at REV moved the same way.
	const before = git(repo, ["ls-tree", "-r", "-z", "--name-only", rev]).split("\0").filter(Boolean);
	for (const [dir, to] of folders)
		if (
			to &&
			!pairs.has(dir) &&
			before.filter((f) => f.startsWith(dir)).every((f) => pairs.get(f) === to + f.slice(dir.length))
		)
			pairs.set(dir, to);
	// Longest first, so a file wins over its folder; each compiled once.
	return [...pairs]
		.sort((x, y) => y[0].length - x[0].length)
		.map(([from, to]) => [new RegExp(`(?<![\\w./-])${escapeRe(from)}${from.endsWith("/") ? "" : "(?![\\w.-])"}`, "g"), to]);
}

function escapeRe(s) {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Where REV's AI docs were: AGENTS.md and every .md under .claude/. */
function docsAt(repo, rev) {
	const all = git(repo, ["ls-tree", "-r", "-z", "--name-only", rev]).split("\0");
	return [
		...all.filter((f) => f === "AGENTS.md"),
		...all.filter((f) => f.startsWith(".claude/") && /\.md$/i.test(f)),
	];
}

/** A doc's text without its frontmatter (a rule's paths:, a skill's name). */
function body(text) {
	return text.replace(/^\uFEFF?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/, "");
}

/**
 * Sentences of REV's AI docs (AGENTS.md and the .claude/ docs, frontmatter
 * left out) found neither in AGENTS.md nor in .claude/ docs now, as
 * {file, text} with the file as REV named it.
 */
export function missingSince(repo, rev, files = repoFiles(repo)) {
	const moved = renames(repo, rev);
	const renamed = (s) => moved.reduce((t, [from, to]) => t.replace(from, () => to), s);
	const now = files
		.filter((f) => f === "AGENTS.md" || (f.startsWith(".claude/") && /\.md$/i.test(f)))
		.map((f) => flatten(body(readFileSync(join(repo, f), "utf8"))))
		.join(" ");
	return docsAt(repo, rev).flatMap((file) =>
		sentences(body(git(repo, ["show", `${rev}:${file}`])))
			.filter((s) => !now.includes(s) && !now.includes(renamed(s)))
			.map((text) => ({ file, text })),
	);
}

function main() {
	const argv = process.argv.slice(2);
	const o = {};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--repo" || a === "--moved-from") {
			const v = argv[++i];
			if (v === undefined) {
				console.error(`${a} needs a value`);
				process.exit(2);
			}
			o[a.slice(2)] = v;
		} else {
			console.error(`unknown option ${a}\nusage: check.mjs [--repo DIR] [--moved-from REV]`);
			process.exit(2);
		}
	}
	try {
		const repo = resolve(o.repo ?? git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim());
		const files = repoFiles(repo);
		const problems = checkDocs(repo, files);
		if (o["moved-from"])
			for (const { file, text } of missingSince(repo, o["moved-from"], files))
				problems.push(`${file}@${o["moved-from"]}: 找不到這段（不在 AGENTS.md 也不在 .claude/ 文件裡）：${text}`);
		for (const p of problems) console.log(p);
		if (problems.length) console.log(`doc-check: ${problems.length} 個問題`);
		process.exitCode = problems.length ? 1 : 0;
	} catch (e) {
		console.error(`doc-check: ${e.stderr?.toString().trim() || e.message}`);
		process.exitCode = 2;
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
	main();
