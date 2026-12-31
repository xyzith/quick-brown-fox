/** Plain sessions ask before their first edit (FOX-254): who gets the hook and the rules, and what Allow leaves behind. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { plainRules } from "../src/manager.ts";
import { type ClaudeCommand, SessionManager } from "../src/sessions.ts";
import { emptyHomeSandbox } from "./fixtures/box.ts";
import { FAKE_CLAUDE } from "./fixtures/session-env.ts";
import { waitFor } from "./fixtures/util.ts";

type Line = {
	type: string;
	argv?: string[];
	request_id?: string;
};

let tmp: string;
const managers: SessionManager[] = [];
const lines: { id: string; event: Line }[] = [];

/** A session manager with its state under a directory whose name a shell would trip over. */
function manager(name: string, extra: Partial<ClaudeCommand> = {}) {
	const sm = new SessionManager(
		join(tmp, name),
		{ bin: process.execPath, prefixArgs: [FAKE_CLAUDE], ...extra },
		{
			event: (id, _seq, event) => lines.push({ id, event: event as Line }),
			exit: () => {},
		},
		{ sandbox: emptyHomeSandbox() },
	);
	managers.push(sm);
	return sm;
}
const seen = (id: string, type: string) =>
	lines.filter((l) => l.id === id && l.event.type === type).map((l) => l.event);
async function argvOf(id: string) {
	await waitFor(() => seen(id, "system").some((e) => e.argv), "init", 30_000);
	return seen(id, "system").find((e) => e.argv)?.argv as string[];
}
const flag = (argv: string[], name: string) =>
	argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined;

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-edit-ask-"));
});
after(async () => {
	for (const sm of managers) await sm.closeAll();
	await rm(tmp, { recursive: true, force: true });
});

test("a plain session's hook asks until the owner allows an edit, then never again", async () => {
	const sm = manager("it's $HOME");
	const file = join(tmp, "a.txt");
	const write = `EDIT ${JSON.stringify({ name: "Write", input: { file_path: file, content: "x" } })}`;
	const id = await sm.create(tmp, write);
	const argv = await argvOf(id);
	const { hooks } = JSON.parse(flag(argv, "--settings") as string);
	const [{ matcher, hooks: run }] = hooks.PreToolUse;
	assert.equal(matcher, "Edit|Write|NotebookEdit");
	const hook = () =>
		execFileSync("sh", ["-c", run[0].command], { encoding: "utf8" });
	assert.equal(JSON.parse(hook()).hookSpecificOutput.permissionDecision, "ask");

	await waitFor(() => seen(id, "control_request").length === 1, "ask", 30_000);
	const requestId = seen(id, "control_request")[0].request_id as string;
	await sm.answer({ sessionId: id, requestId, decision: "deny" });
	await waitFor(() => seen(id, "result").length === 1, "denied", 30_000);
	assert.equal(
		JSON.parse(hook()).hookSpecificOutput.hookEventName,
		"PreToolUse",
	);
	assert.equal(existsSync(file), false);

	await sm.send(id, write);
	await waitFor(() => seen(id, "control_request").length === 2, "ask", 30_000);
	await sm.answer({
		sessionId: id,
		requestId: seen(id, "control_request")[1].request_id as string,
		decision: "allow",
	});
	await waitFor(() => existsSync(file), "the edit", 30_000);
	assert.equal(hook(), "");
});

test("no hook and no rules for a planner or for Grok", async () => {
	const planner = await manager("planner").create(tmp, "hi", { planner: true });
	const grok = await manager("grok", { kind: "grok" }).create(tmp, "hi");
	for (const id of [planner, grok]) {
		const argv = await argvOf(id);
		assert.equal(flag(argv, "--settings"), undefined);
		assert.doesNotMatch(
			flag(argv, "--append-system-prompt") as string,
			/Changes in this session/,
		);
	}
});

test("the rules say so once an edit was allowed before", () => {
	assert.doesNotMatch(plainRules(false), /already allowed/);
	assert.match(plainRules(true), /already allowed/);
	assert.match(plainRules(false), /AskUserQuestion/);
});
