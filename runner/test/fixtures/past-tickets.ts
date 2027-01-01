import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, utimes, writeFile } from "node:fs/promises";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { chatLine } from "./chat-time.ts";
import {
	type RepoWorld,
	repoAdded,
	repoTicket,
	repoWorld,
} from "./repo-world.ts";
import { apiUsage, assistantLine } from "./turns.ts";
import { sleep, tamperTicket, waitFor } from "./util.ts";

const HOST = "127.0.0.1";
const DAY = 86_400_000;
const MODEL = "claude-test";
export const PAST_REPO = { name: "demo-app", path: "work/demo-app" };
const SETTLE_MS = 60_000;

const spread = (n: number) =>
	createHash("sha256").update(String(n)).digest().readUInt32BE() / 2 ** 32;

const SOURCE_LINE =
	"\tconst entry = await store.read(key); // returns undefined when missing\n";

function pastLog(id: string, n: number, bytes: number, endMs: number) {
	const lines: string[] = [];
	let size = 0;
	let usd = 0;
	let step = 0;
	const tokens = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
	const startMs = endMs - 3 * 3_600_000;
	const atMs = () => startMs + Math.min(size / bytes, 1) * (endMs - startMs);
	const at = () => new Date(atMs()).toISOString();
	const add = (line: object) => {
		const s = `${JSON.stringify({ ...line, session_id: id })}\n`;
		size += s.length;
		lines.push(s);
	};
	const call = () => {
		step++;
		const u = apiUsage(4, 900 + step, 20_000 + 700 * step, 250);
		tokens.input += u.input_tokens;
		tokens.cacheWrite += u.cache_creation_input_tokens;
		tokens.cacheRead += u.cache_read_input_tokens;
		tokens.output += u.output_tokens;
		usd += 0.02;
		const tool = `toolu_${n}_${step}`;
		const input = { file_path: `/srv/demo-app/src/part-${step}.ts` };
		add({
			...assistantLine(`msg_${n}_${step}`, u, {
				content: [{ type: "tool_use", id: tool, name: "Read", input }],
			}),
			timestamp: at(),
		});
		const content = SOURCE_LINE.repeat(
			5 + Math.floor(75 * spread(n * 1000 + step)),
		);
		add(chatLine.toolResult(tool, content, atMs()));
	};
	add({ type: "system", subtype: "init", model: MODEL, written_at: at() });
	do {
		add(chatLine.user("Go on with the next part.", atMs()));
		for (let i = 0; i < 20 && (i < 2 || size < bytes); i++) call();
		add({
			type: "result",
			subtype: "success",
			is_error: false,
			result: "This part is done.",
			num_turns: step,
			duration_ms: 240_000,
			total_cost_usd: usd,
			modelUsage: {
				[MODEL]: {
					inputTokens: tokens.input,
					cacheCreationInputTokens: tokens.cacheWrite,
					cacheReadInputTokens: tokens.cacheRead,
					outputTokens: tokens.output,
					costUSD: usd,
				},
			},
			written_at: at(),
		});
	} while (size < bytes);
	return { text: lines.join(""), usd };
}

interface PastSession {
	title: string;
	kind: "ticket" | "planner" | "plain";
	ticket?: number;
}

async function pastSession(w: RepoWorld, n: number, s: PastSession) {
	const id = randomUUID();
	const dir = join(w.paths.stateDir, "sessions", id);
	// Inside the 30 days after which a runner deletes archived sessions.
	const endMs = Date.now() - DAY * (1 + 27 * spread(n));
	const bytes = 40_000 + 660_000 * spread(-n) ** 1.5;
	const log = pastLog(id, n, bytes, endMs);
	const file = join(dir, "out.jsonl");
	const cwd = join(w.home, PAST_REPO.path);
	const iso = (ms: number) => new Date(ms).toISOString();
	const meta = {
		id,
		cwd,
		title: s.title,
		agent: "claude",
		createdAt: iso(endMs - 3 * 3_600_000),
		doneAt: iso(endMs),
		doneSize: Buffer.byteLength(log.text),
		...(s.kind === "planner" && { planner: { repoDir: cwd } }),
		...(s.kind === "ticket" && {
			cwd: join(w.paths.stateDir, "worktrees", id),
			ticket: s.ticket,
			repo: PAST_REPO.name,
			weight: "medium",
			authorization: randomUUID(),
			tokenHash: createHash("sha256").update(id).digest("hex"),
			spec: {
				hash: createHash("sha256").update(s.title).digest("base64url"),
				at: 0,
			},
			worktree: {
				repo: cwd,
				path: join(w.paths.stateDir, "worktrees", id),
				branch: `fox/${id.slice(0, 8)}`,
				base: "main",
				removed: true,
			},
		}),
		...(spread(n + 0.5) < 0.7 && { archivedAt: iso(endMs + 60_000) }),
	};
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "meta.json"), JSON.stringify(meta));
	await writeFile(file, log.text);
	await utimes(file, endMs / 1000, endMs / 1000);
	return { id, usd: log.usd, bytes: log.text.length };
}

/** Each past ticket's cost. */
export type Past = ReadonlyMap<number, number>;

export async function usedWorld(o: { tickets: number; sessions: number }) {
	const w = await repoWorld({ clone: [PAST_REPO.path] });
	await repoAdded(w, { ...PAST_REPO, url: w.up });
	const past = new Map<number, number>();
	let sessions = 0;
	let bytes = 0;
	const write = async (s: PastSession) => {
		const made = await pastSession(w, ++sessions, s);
		bytes += made.bytes;
		return made;
	};
	for (let i = 1; i <= o.tickets; i++) {
		const title = `Past work ${i}`;
		const { id } = w.tickets.create(
			{
				title,
				repo: PAST_REPO.name,
				story: "Done some time ago.",
				acceptance: ["It works"],
			},
			"user",
		);
		const s = await write({ title, kind: "ticket", ticket: id });
		past.set(id, s.usd);
		tamperTicket(w.db, id, (t) => {
			t.status = "done";
			t.ranOn = "nova";
			t.sessions = [s.id];
		});
	}
	for (let i = 1; sessions < o.sessions; i++)
		await write(
			i % 3
				? { title: `Plan ${i}`, kind: "planner" }
				: { title: `Question ${i}`, kind: "plain" },
		);
	assert.ok(bytes < 300_000_000, `${bytes} bytes of logs`);
	return { w, past };
}

export async function pastCostsIn(w: RepoWorld, past: Past) {
	const missing = () =>
		[...past].filter(
			([id, usd]) =>
				Math.abs((repoTicket(w, id).costs?.nova ?? -1) - usd) > 0.001,
		);
	for (const end = performance.now() + SETTLE_MS; missing().length; ) {
		assert.ok(
			performance.now() < end,
			`the hub lacks the cost of ${missing().length} of ${past.size} tickets`,
		);
		await sleep(500);
	}
}

export class HubLink {
	http = "";
	#down = false;
	readonly #sockets = new Set<Socket>();

	static async start(w: RepoWorld) {
		const link = new HubLink();
		const port = Number(new URL(w.http).port);
		const server = createServer((runner) => {
			if (link.#down) return void runner.destroy();
			const hub = connect({ port, host: HOST });
			for (const [a, b] of [
				[runner, hub],
				[hub, runner],
			]) {
				link.#sockets.add(a);
				a.on("error", () => {});
				a.on("close", () => {
					link.#sockets.delete(a);
					b.end();
				});
				a.on("data", (d) => b.writable && b.write(d));
			}
		});
		await new Promise<void>((r) => server.listen(0, HOST, r));
		link.http = `http://${HOST}:${(server.address() as AddressInfo).port}`;
		const { close } = w;
		w.close = async () => {
			server.close();
			link.down();
			await close();
		};
		return link;
	}

	down() {
		this.#down = true;
		for (const s of this.#sockets) s.destroy();
	}

	up() {
		this.#down = false;
	}
}

export const novaOffline = (w: RepoWorld) =>
	waitFor(() => !w.relay.runnerState("nova").online, "NOVA is offline");
