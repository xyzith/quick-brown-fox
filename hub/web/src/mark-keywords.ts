import { el } from "./dom.ts";
import type { FoxKeyword } from "./keyword.ts";
import type { Dictionary } from "./keywords.ts";

const SKIP =
	"a, code, pre, h1, h2, h3, h4, h5, h6, button, summary, label, time";

const isMark = (n: Node): n is FoxKeyword =>
	n instanceof Element && n.localName === "fox-keyword";

/**
 * Marks every keyword in the text under `roots`, which reads the same after.
 * Called again it moves no mark that is still right, so one may hold the focus.
 */
export function markKeywords(roots: Iterable<Node>, dictionary: Dictionary) {
	for (const root of roots) markUnder(root, dictionary);
}

function markUnder(node: Node, dictionary: Dictionary) {
	if (node instanceof Element && node.matches(SKIP)) return;
	let run: ChildNode[] = [];
	for (const child of [...node.childNodes]) {
		if (child instanceof Text || isMark(child)) {
			run.push(child);
			continue;
		}
		markRun(run, dictionary);
		run = [];
		markUnder(child, dictionary);
	}
	markRun(run, dictionary);
}

function markRun(run: ChildNode[], dictionary: Dictionary) {
	if (!run.length) return;
	const text = run.map((n) => n.textContent).join("");
	const hits = dictionary.find(text);
	const there = marksIn(run);
	const marks = hits.map(
		({ from, to }) =>
			there.get(`${from}-${to}`) ?? el("fox-keyword", {}, text.slice(from, to)),
	);
	const kept = new Set<Node>(marks.filter((m) => run.includes(m)));
	if (kept.size !== hits.length || kept.size !== there.size) {
		const nodes = hits.flatMap(({ from }, i) => [
			new Text(text.slice(hits[i - 1]?.to ?? 0, from)),
			marks[i],
		]);
		nodes.push(new Text(text.slice(hits.at(-1)?.to ?? 0)));
		putAround(run, nodes, kept);
	}
	hits.forEach(({ keyword }, i) => {
		marks[i].keyword = keyword;
		marks[i].dictionary = dictionary;
	});
}

/** The marks of `run` by where they are in its text. */
function marksIn(run: ChildNode[]): Map<string, FoxKeyword> {
	const marks = new Map<string, FoxKeyword>();
	let at = 0;
	for (const n of run) {
		const from = at;
		at += n.textContent?.length ?? 0;
		if (isMark(n)) marks.set(`${from}-${at}`, n);
	}
	return marks;
}

/** Puts `nodes` in the place of `run`, never detaching the `kept` ones. */
function putAround(run: ChildNode[], nodes: ChildNode[], kept: Set<Node>) {
	const parent = run[0].parentNode;
	let next = run[run.length - 1].nextSibling;
	for (const n of run) if (!kept.has(n)) n.remove();
	for (const n of nodes.reverse()) {
		if (!kept.has(n)) parent?.insertBefore(n, next);
		next = n;
	}
}
