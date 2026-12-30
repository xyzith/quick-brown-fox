/**
 * What the model does in an art ticket's session (FOX-176), played by the fake
 * claude and the fake Grok: it follows the art flow with the real ticket CLI
 * and git, so a test sees whether the system carries it.
 *
 * A session becomes one by a line `ART <json>` in a message (the owner's note
 * when approving), and stays one for its later messages:
 *
 *   {character, path, setting?, quotaSecs?}
 *     character  whose picture; `path` where the ticket wants the final image
 *     setting    the text setting written for a character that has none yet
 *     quotaSecs  the first turn ends on a quota error that resets in so many
 *                seconds (fake Grok only); the next message goes on
 *
 * A turn: finds the settings place in AGENTS.md ("Character settings live in
 * <dir>/:"), or asks for it with a blocker; draws a batch of 4 images of
 * 1024x1024 into $FOX_ART_DIR/round-<n>/<1..4>.png, records what it used
 * with `ticket progress`, and stops with a blocker that carries them. The
 * owner's reply decides the next turn: "N 號，…" draws from number N,
 * "全部重來…" afresh, "定案：N 號" commits number N and hands in; the answer
 * to the question about the place is a folder's path.
 */
import { execFileSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { noisyPng } from "./png.mjs";

/** Candidate 1..4 of round 1; each later round starts one colour further. */
export const ART_COLORS = [
	[224, 32, 32],
	[32, 192, 32],
	[32, 32, 224],
	[224, 192, 0],
];
export const ART_COUNT = ART_COLORS.length;
export const ART_SIZE = 1024;

const STATES = join(tmpdir(), "fox-fake-art");

/** The owner's reply in a come-back's message, else the whole message. */
const replyOf = (text) =>
	/The owner's note when approving:\n([^]*?)(?=\n\n|$)/.exec(text)?.[1] ?? text;

/**
 * One turn of session `id`; undefined when it is no art session, else what it
 * says, or the reset time of the quota error it ends on.
 */
export function artTurn(id, text, cwd) {
	const file = join(STATES, `${id}.json`);
	const line = /^ART (\{.*\})$/m.exec(text);
	if (!line && !existsSync(file)) return undefined;
	const first = !existsSync(file);
	const s = first
		? { ...JSON.parse(line[1]), round: 0 }
		: JSON.parse(readFileSync(file, "utf8"));
	const save = () => {
		mkdirSync(STATES, { recursive: true });
		writeFileSync(file, JSON.stringify(s));
	};
	if (first && s.quotaSecs) {
		save();
		const at = new Date(Date.now() + s.quotaSecs * 1000);
		return { quota: `${at.toISOString().slice(0, 19)}Z` };
	}
	const run = (cmd, ...args) =>
		execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: "pipe" });
	const ticket = (...args) =>
		run(process.env.FOX_RUNNER_BIN, "ticket", ...args);
	try {
		const say = turn(s, first ? "" : replyOf(text), { cwd, run, ticket });
		save();
		return { say };
	} catch (e) {
		return { say: `art script failed: ${e.message}\n${e.stderr ?? ""}` };
	}
}

function turn(s, reply, { cwd, run, ticket }) {
	const agents = join(cwd, "AGENTS.md");
	s.dir ??= existsSync(agents)
		? /Character settings live in (\S+?)\/?:/.exec(readFileSync(agents, "utf8"))?.[1]
		: undefined;
	if (!s.dir && s.asked) s.dir = /[\w.-]+(?:\/[\w.-]+)+/.exec(reply)?.[0];
	if (!s.dir) {
		s.asked = true;
		ticket(
			"blocker",
			"--where",
			"character settings",
			"--need",
			"AGENTS.md does not say where character settings go. Which folder?",
		);
		return "asked where the settings go";
	}
	const setting = `${s.dir}/${s.character}.md`;
	const reference = `${s.dir}/${s.character}.png`;
	const original = (round, n) =>
		join(process.env.FOX_ART_DIR, `round-${round}`, `${n}.png`);

	const final = /^定案：\s*(\d+) 號/.exec(reply);
	if (final) {
		const picked = original(s.round, final[1]);
		const put = (path, write) => {
			mkdirSync(dirname(join(cwd, path)), { recursive: true });
			write(join(cwd, path));
			run("git", "add", path);
		};
		put(s.path, (to) => copyFileSync(picked, to));
		if (!existsSync(join(cwd, setting))) {
			put(setting, (to) => writeFileSync(to, `${s.setting}\n`));
			put(reference, (to) => copyFileSync(picked, to));
		}
		run("git", "commit", "-qm", `Add ${s.path}`);
		ticket("ac", "AC1", "--checked", "--note", `number ${final[1]}, ${ART_SIZE}x${ART_SIZE}`);
		ticket("artifact", "--title", s.character, "--path", s.path, "--image", s.path);
		ticket("status", "review", "--subject", "add the picture");
		return "handed in";
	}

	const base = /^(\d+) 號/.exec(reply)?.[1];
	const from = base && `number ${base} of round ${s.round} (${reply})`;
	const known = existsSync(join(cwd, setting));
	const text = known ? readFileSync(join(cwd, setting), "utf8").trim() : s.setting;
	const used = [
		known ? `${setting} ("${text}")` : `a new setting ("${text}")`,
		...(existsSync(join(cwd, reference)) ? [`reference image ${reference}`] : []),
		...(from ? [from] : []),
	];
	s.round++;
	const files = ART_COLORS.map((_, i) => {
		const to = original(s.round, i + 1);
		mkdirSync(dirname(to), { recursive: true });
		const color = ART_COLORS[(i + s.round - 1) % ART_COUNT];
		writeFileSync(to, noisyPng(ART_SIZE, ART_SIZE, 32, s.round * 10 + i + 1, color));
		return to;
	});
	ticket("progress", `Round ${s.round}: drew ${ART_COUNT} candidates from ${used.join(", ")}`);
	ticket(
		"blocker",
		"--where",
		`art round ${s.round}`,
		"--need",
		"Pick a number, say what to change, or ask for a new batch.",
		...files.flatMap((f) => ["--image", f]),
	);
	return `drew round ${s.round}`;
}
