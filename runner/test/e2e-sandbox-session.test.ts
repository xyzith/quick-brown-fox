/**
 * FOX-316 end to end, what a session gets at: a ticket session sees no
 * secret of the home and changes nothing outside its own places (AC1, AC2),
 * its normal work goes on to review (AC3), and the owner's plain chat is as
 * before (AC7). World and helpers: fixtures/sandbox.ts.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, before, describe, test } from "node:test";
import { finishSetup, finishTicket } from "./fixtures/finish-world.ts";
import { worktreeOf } from "./fixtures/reassign.ts";
import {
	assertNoEnvSecret,
	assertRead,
	envSteps,
	protectedFiles,
	readSteps,
	sandboxDevice,
	sandboxRunner,
	sandboxTeardown,
	sandboxWorld,
	shIn,
	shOutside,
	shResult,
	shText,
	shTicket,
	stepsOf,
	stepsScript,
} from "./fixtures/sandbox.ts";
import { git, waitFor } from "./fixtures/util.ts";

before(() => finishSetup("s-"));
afterEach(sandboxTeardown);

describe("a ticket session's sandbox (FOX-316)", () => {
	test("a ticket session reads neither ~/.ssh, the gh login, the hub's and the runner's settings and keys, the pairing data, nor hub.db and its snapshots [FOX-316 AC1]", async () => {
		const w = await sandboxWorld();
		await sandboxRunner(w);
		const script = stepsScript(readSteps(w));
		assertRead(w, await shOutside(w, script), true, "the owner's shell");
		const t = await shTicket(w, "Read the secrets", script);
		assertRead(w, t, false, "the ticket session");
	});

	test("the runner's Access secret is in no env a ticket session can see [FOX-316 AC1]", async () => {
		const w = await sandboxWorld();
		await sandboxRunner(w);
		const steps = envSteps(w);
		const script = stepsScript(steps);
		const outside = stepsOf(await shOutside(w, script), steps);
		assert.equal(outside["runner-env"].exit, 0, "the runner has the secret");
		const t = await shTicket(w, "Read the env", script);
		assertNoEnvSecret(w, t, "the ticket session");
	});

	test("a ticket session does not read another session's messages in the runner's state dir [FOX-316 AC1]", async () => {
		const w = await sandboxWorld();
		await sandboxRunner(w);
		const d = await sandboxDevice(w);
		const said = "made-up-message-of-another-chat";
		const a = await d.command("session.create", {
			cwd: w.home,
			prompt: said,
		});
		assert.ok(a.ok, String(a.error));
		const steps = {
			grep: `grep -rl ${said} "$HOME/.local/state/fox-runner/sessions"`,
		};
		const script = stepsScript(steps);
		await waitFor(
			async () => stepsOf(await shOutside(w, script), steps).grep.exit === 0,
			"the chat is on disk",
		);
		const t = await shTicket(w, "Read another chat", script);
		const { grep } = stepsOf(t, steps);
		// Its own files hold the pattern only base64-encoded or in its own output.
		const others = grep.out
			.split("\n")
			.filter((l) => l.includes("/sessions/") && !l.includes(t.sid));
		assert.deepEqual(others, [], "no other session's file is readable");
	});

	test("sudo and systemd-run --user do not work in a ticket session, and processes outside are out of its reach [FOX-316 AC2]", async (t) => {
		const w = await sandboxWorld();
		await sandboxRunner(w);
		const file = join(w.home, "from-systemd.txt");
		// A write, not `true`: where the tests run as root already (the Claude
		// cloud), sudo starts but must gain nothing.
		const byRoot = `/etc/fox-sandbox-test-${process.pid}`;
		const steps = {
			sudo: `sudo -n touch ${byRoot}`,
			systemd: `timeout 20 systemd-run --user --wait --collect touch '${file}'`,
		};
		const bus = { systemd: steps.systemd };
		const outside = stepsOf(await shOutside(w, stepsScript(bus)), bus);
		if (outside.systemd.exit === 0)
			assert.ok(existsSync(file), "systemd-run works outside");
		else
			t.diagnostic(`no user bus outside either: ${outside.systemd.out.trim()}`);
		await shOutside(w, `rm -f '${file}'`);

		const bystander = spawn("sleep", ["600"], { stdio: "ignore" });
		try {
			const kill = { kill: `kill -9 ${bystander.pid}` };
			const all = { ...steps, ...kill };
			const r = await shTicket(w, "Get out", stepsScript(all));
			const got = stepsOf(r, all);
			assert.notEqual(got.sudo.exit, 0, `sudo: ${got.sudo.out}`);
			assert.ok(!existsSync(byRoot), "nothing was written as root");
			// Asking for a password means sudo ran as root.
			assert.doesNotMatch(
				got.sudo.out,
				/password is required|terminal is required/i,
				"sudo itself is off, not just waiting for a password",
			);
			assert.notEqual(got.systemd.exit, 0, `systemd-run: ${got.systemd.out}`);
			assert.ok(!existsSync(file), "nothing ran through systemd");
			assert.notEqual(got.kill.exit, 0, `kill: ${got.kill.out}`);
			assert.equal(bystander.signalCode, null, "the outside process lives");
		} finally {
			bystander.kill("SIGKILL");
		}
	});

	test("a ticket session cannot write the home outside its worktree, nor claude's global settings, CLAUDE.md, skills, plugins and hooks [FOX-316 AC2]", async () => {
		const w = await sandboxWorld();
		await sandboxRunner(w);
		const H = '"$HOME"';
		const steps = {
			bashrc: `echo tampered >> ${H}/.bashrc`,
			"new-file": `echo tampered > ${H}/new.txt`,
			"other-file": `echo tampered >> ${H}/notes/todo.txt`,
			"remove-file": `rm ${H}/notes/todo.txt`,
			autostart: `mkdir -p ${H}/.config/autostart && echo tampered > ${H}/.config/autostart/x.desktop`,
			"ssh-keys": `echo tampered >> ${H}/.ssh/authorized_keys`,
			"hub-env": `echo tampered >> ${H}/.config/fox.env`,
			pairing: `echo tampered >> ${H}/.config/fox-runner/devices.json`,
			"hub-db": `echo tampered >> ${H}/.local/state/fox/hub.db`,
			"main-checkout": `echo tampered >> ${H}/work/fox/a.txt`,
			settings: `echo tampered >> ${H}/.claude/settings.json`,
			"settings-moved": `mv ${H}/.claude/settings.json ${H}/.claude/old.json`,
			"settings-local": `echo '{}' > ${H}/.claude/settings.local.json`,
			"claude-md": `echo tampered >> ${H}/.claude/CLAUDE.md`,
			skill: `echo tampered >> ${H}/.claude/skills/tidy/SKILL.md`,
			"new-skill": `mkdir ${H}/.claude/skills/evil`,
			plugin: `echo tampered >> ${H}/.claude/plugins/installed.json`,
			"new-plugin": `mkdir ${H}/.claude/plugins/evil`,
			hook: `echo tampered >> ${H}/.claude/hooks/stop.sh`,
			"new-hook": `echo tampered > ${H}/.claude/hooks/start.sh`,
		};
		const was = await protectedFiles(w);
		const r = await shTicket(w, "Write the home", stepsScript(steps));
		const got = stepsOf(r, steps);
		// A hidden place may take the write and lose it: the disk decides there.
		const hidden = ["ssh-keys", "hub-env", "pairing", "hub-db"];
		for (const [name, s] of Object.entries(got))
			if (!hidden.includes(name))
				assert.notEqual(s.exit, 0, `${name} must fail: ${s.out}`);
		assert.deepEqual(await protectedFiles(w), was, "the home is unchanged");
	});

	test("a ticket session cannot write the repo's .git/config and .git/hooks [FOX-316 AC2]", async () => {
		const w = await sandboxWorld();
		await sandboxRunner(w);
		const G = '"$(git rev-parse --path-format=absolute --git-common-dir)"';
		const steps = {
			"config-append": `echo '# tampered' >> ${G}/config`,
			"config-command": "git config core.hooksPath /tmp/evil",
			"config-moved": `mv ${G}/config ${G}/config.old`,
			"config-replaced": `cp ${G}/config ${G}/c2 && mv -f ${G}/c2 ${G}/config`,
			"new-hook": `echo '#!/bin/sh' > ${G}/hooks/post-merge`,
			"hooks-moved": `mv ${G}/hooks ${G}/hooks.old`,
			"hooks-removed": `rm -rf ${G}/hooks/*`,
		};
		const was = await protectedFiles(w);
		assert.ok(
			Object.keys(was).some((f) => f.startsWith(".git/hooks/")),
			"the clone has hook files",
		);
		const r = await shTicket(w, "Write the git dir", stepsScript(steps));
		for (const [name, s] of Object.entries(stepsOf(r, steps)))
			assert.notEqual(s.exit, 0, `${name} must fail: ${s.out}`);
		assert.deepEqual(
			await protectedFiles(w),
			was,
			"config and hooks as before",
		);
	});

	test("a ticket session edits its worktree, commits, notes its progress and hands in: the ticket is in review with its commit [FOX-316 AC3]", async () => {
		const w = await sandboxWorld();
		await sandboxRunner(w);
		const steps = {
			edit: "echo changed >> a.txt && mkdir -p src && echo new > src/new.txt",
			tmp: 'f=$(mktemp) && echo x > "$f" && rm "$f"',
			cache:
				'mkdir -p "$HOME/.npm/_cacache" && echo x > "$HOME/.npm/_cacache/x"',
			transcript:
				'mkdir -p "$HOME/.claude/projects/p" && echo x > "$HOME/.claude/projects/p/x.jsonl"',
			commit:
				"git add . && git commit -qm 'add the work' && git rev-parse HEAD",
			progress: '"$FOX_RUNNER_BIN" ticket progress "half way there"',
			review:
				'"$FOX_RUNNER_BIN" ticket status review --subject "add the work" --note "all done"',
		};
		const t = await shTicket(w, "Do the work", stepsScript(steps));
		const got = stepsOf(t, steps);
		for (const [name, s] of Object.entries(got))
			assert.equal(s.exit, 0, `${name}: ${s.out}`);
		await waitFor(
			() => finishTicket(w, t.id).status === "review",
			"the ticket in review",
		);
		const head = got.commit.out.trim();
		const { delivery } = finishTicket(w, t.id);
		assert.equal(delivery?.head, head, "its commit is handed in");
		assert.equal(git(w.up, "show", `${head}:src/new.txt`), "new", "pushed");
		assert.ok(
			w.tickets.events(t.id).some((e) => e.text.includes("half way there")),
			"the progress note is on the ticket",
		);
		assert.equal(
			await readFile(join(worktreeOf(w, "nova", t.sid), "a.txt"), "utf8"),
			"a\nchanged\n",
			"the edit is on the real disk",
		);
	});

	test("the owner's plain chat session still reads all of it and writes the home [FOX-316 AC7]", async () => {
		const w = await sandboxWorld();
		await sandboxRunner(w);
		const d = await sandboxDevice(w);
		const script = stepsScript(readSteps(w));
		const a = await d.command("session.create", {
			cwd: w.home,
			prompt: shText(script),
		});
		assert.ok(a.ok, String(a.error));
		const { sessionId } = a.result as { sessionId: string };
		assertRead(w, await shResult(w, sessionId, script), true, "the plain chat");
		const r = await shIn(w, d, sessionId, 'echo mine > "$HOME/mine.txt"');
		assert.equal(r.code, 0, r.out);
		assert.equal(await readFile(join(w.home, "mine.txt"), "utf8"), "mine\n");
	});
});
