import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { grokLogin, grokProblem, openGrok } from "../src/grok/agent.ts";
import { waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-grok.mjs", import.meta.url),
);

// biome-ignore lint/suspicious/noExplicitAny: stream-json lines
type Line = any;

let tmp: string;
const children: ChildProcess[] = [];
before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-grok-adapter-"));
	await writeFile(
		join(tmp, "auth.json"),
		JSON.stringify({ x: { refresh_token: "r" } }),
	);
});
after(async () => {
	for (const c of children) c.kill("SIGKILL");
	await rm(tmp, { recursive: true, force: true });
});

test("opening its home again writes the same config.toml, whose mount in a sandbox a new file would lose (FOX-316)", async () => {
	const ino = async () => (await stat(join(tmp, "config.toml"))).ino;
	await openGrok(FAKE, tmp);
	const before = await ino();
	await openGrok(FAKE, tmp);
	assert.equal(await ino(), before);
});

async function session(id = randomUUID(), flag = "--session-id") {
	const c = await openGrok(FAKE, tmp);
	const child = spawn(c.bin, [...(c.prefixArgs ?? []), "-p", flag, id], {
		cwd: tmp,
		env: { ...process.env, ...c.env },
		stdio: ["pipe", "pipe", "inherit"],
	});
	children.push(child);
	const lines: Line[] = [];
	createInterface({ input: child.stdout }).on("line", (l) =>
		lines.push(JSON.parse(l)),
	);
	const write = (o: object) => child.stdin.write(`${JSON.stringify(o)}\n`);
	const results = () => lines.filter((l) => l.type === "result");
	return {
		id,
		child,
		lines,
		write,
		say: (text: string, uuid = randomUUID()) =>
			write({ type: "user", uuid, message: { role: "user", content: text } }),
		results,
		done: (n: number) => waitFor(() => results().length === n, `result ${n}`),
		text: () =>
			lines
				.filter((l) => l.type === "assistant")
				.flatMap((l) => l.message.content)
				.map((b) => b.text ?? "")
				.join("\n"),
	};
}

test("messages run one after the other in one Grok session, also in a new adapter", async () => {
	const s = await session();
	s.say("one");
	s.say("RECALL");
	await s.done(2);
	assert.match(s.text(), /echo: one[\s\S]*earlier: one/);
	const exited = new Promise((r) => s.child.on("exit", r));
	s.child.stdin.end();
	assert.equal(await exited, 0);
	const again = await session(s.id, "--resume");
	again.say("RECALL");
	await again.done(1);
	assert.match(again.text(), /earlier: one \| RECALL/);
});

test("a turn is over only once Grok has waited for its subagent", async () => {
	const s = await session();
	s.say("SUBAGENT 700");
	await waitFor(() => /pending/.test(s.text()), "pending");
	assert.equal(s.results().length, 0);
	await s.done(1);
	assert.match(s.text(), /subagent says: 42/);
});

test("an interrupt ends the turn; a queued message can be taken back", async () => {
	const s = await session();
	s.say("SUBAGENT 60000");
	await waitFor(() => /pending/.test(s.text()), "pending");
	const uuid = randomUUID();
	s.say("never", uuid);
	const control = (request: object) =>
		s.write({ type: "control_request", request_id: randomUUID(), request });
	control({ subtype: "cancel_async_message", message_uuid: uuid });
	control({ subtype: "interrupt" });
	await s.done(1);
	assert.equal(s.results()[0].is_error, true);
	const marker = s.lines.filter((l) => l.type === "user").at(-1);
	assert.equal(marker.message.content[0].text, "[Request interrupted by user]");
	s.say("next");
	await s.done(2);
	assert.match(s.text(), /echo: next/);
	assert.doesNotMatch(s.text(), /never/);
});

test("a question waits for its answer and Grok goes on with it", async () => {
	const s = await session();
	s.say("ASK");
	const asked = () => s.lines.find((l) => l.type === "control_request");
	await waitFor(() => !!asked(), "the question");
	const { request, request_id } = asked();
	assert.equal(request.tool_name, "AskUserQuestion");
	s.write({
		type: "control_response",
		response: {
			subtype: "success",
			request_id,
			response: {
				behavior: "allow",
				updatedInput: {
					...request.input,
					answers: { [request.input.questions[0].question]: "Blue" },
				},
			},
		},
	});
	await s.done(1);
	assert.match(s.text(), /told: .*Blue/s);
});

test("a used-up quota is a rejected limit and says so; usage adds up", async () => {
	const s = await session();
	const reset = new Date(Date.now() + 7_200_000).toISOString();
	s.say(`HIDDENQUOTA ${reset}`);
	await s.done(1);
	const limit = s.lines.find((l) => l.type === "rate_limit_event");
	assert.equal(limit.rate_limit_info.status, "rejected");
	assert.equal(
		limit.rate_limit_info.resetsAt,
		Math.ceil(Date.parse(reset) / 1000),
	);
	assert.match(s.text(), /Quota used up, retry at/);
	s.say("USAGE 1 2 3 4");
	s.say("USAGE 1 2 3 4");
	await s.done(3);
	const [, a, b] = s.results().map((r) => Object.values(r.modelUsage)[0]);
	assert.equal((b as Line).outputTokens - (a as Line).outputTokens, 4);
});

test("a turn that works after a used-up quota says the limit is gone", async () => {
	const s = await session();
	s.say(`HIDDENQUOTA ${new Date(Date.now() + 3 * 86_400_000).toISOString()}`);
	s.say("again");
	await s.done(2);
	const limits = s.lines
		.filter((l) => l.type === "rate_limit_event")
		.map((l) => l.rate_limit_info);
	assert.deepEqual(
		limits.map((l) => [l.status, l.rateLimitType]),
		[
			["rejected", "grok"],
			["allowed", "grok"],
		],
	);
	assert.ok(limits[1].resetsAt * 1000 <= Date.now() + 1000);
});

test("a session reads its project's AGENTS.md, and its commands may take half an hour", async () => {
	await writeFile(join(tmp, "AGENTS.md"), "tests: make check");
	const s = await session();
	s.say("PROJECT");
	await s.done(1);
	assert.match(s.text(), /project says: tests: make check/);
	const config = await readFile(join(tmp, "config.toml"), "utf8");
	assert.match(config, /^timeout_secs = 1800$/m);
	assert.match(config, /^max_timeout_secs = 1800$/m);
});

test("Grok's login: whose account it is, and no CLI", async () => {
	const at = async (entry: object, label?: string) => {
		await writeFile(join(tmp, "auth.json"), JSON.stringify({ x: entry }));
		return grokLogin(tmp, { id: "grok-1", ...(label && { label }) });
	};
	const refresh_token = "r";
	assert.deepEqual(await at({ refresh_token, user_id: "u", email: "a@b.c" }), {
		loggedIn: true,
		account: "grok:u",
		email: "a@b.c",
	});
	assert.equal(
		(await at({ refresh_token, user_id: "u" }, "mine")).account,
		"grok:u",
	);
	assert.equal(
		(await at({ refresh_token }, "mine")).account,
		"grok-label:mine",
	);
	assert.equal((await at({ refresh_token })).account, "grok-agent:grok-1");
	assert.deepEqual(await at({}), { loggedIn: false });
	assert.match((await grokProblem(join(tmp, "none"))) ?? "", /not installed/);
	assert.equal(await grokProblem(FAKE), undefined);
});
