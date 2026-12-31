import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type Box, removeTree, Sandbox } from "../src/sandbox.ts";
import { snapshot } from "../src/test-job.ts";
import { git, gitRepo } from "./fixtures/util.ts";

/** Not under /tmp, where a runner's state never is: git-ignored, and writable. */
const PLACE = fileURLToPath(new URL("../../node_modules/", import.meta.url));
const CMD_EXE = "/mnt/c/Windows/System32/cmd.exe";

describe("sandbox (FOX-316)", () => {
	let dir: string;
	let home: string;
	let state: string;
	let tree: string;
	let tmp: string;
	let sandbox: Sandbox;

	before(() => {
		dir = realpathSync(mkdtempSync(join(PLACE, ".fox-sandbox-")));
		home = join(dir, "home");
		state = join(home, ".local/state/fox-runner");
		const config = join(home, ".config/fox-runner");
		tmp = join(state, "sessions/a/tmp");
		for (const d of [config, tmp, join(state, "box"), join(home, ".ssh")])
			mkdirSync(d, { recursive: true });
		writeFileSync(join(home, ".ssh/id"), "secret");
		writeFileSync(join(home, ".netrc"), "secret");
		writeFileSync(join(home, "notes"), "plain");
		writeFileSync(join(config, "devices.json"), "secret");
		writeFileSync(join(state, "quota.json"), "secret");
		const repo = join(home, "work/fox");
		mkdirSync(join(home, "work"));
		gitRepo(repo);
		tree = join(state, "worktrees/a");
		git(repo, "worktree", "add", "-q", "-b", "fox/a", tree);
		sandbox = new Sandbox({ home, configDir: config, stateDir: state });
	});
	after(() => rmSync(dir, { recursive: true, force: true }));

	/** What `script` prints in the worktree's sandbox, and whether it exited 0. */
	async function run(script: string, box: Partial<Box> = {}, env = {}) {
		const b = await sandbox.wrap(
			"bash",
			["-c", script],
			{ ...process.env, HOME: home, ...env },
			{ cwd: tree, tree, tmp, ...box },
		);
		return new Promise<{ ok: boolean; out: string }>((res) =>
			execFile(b.bin, b.args, { env: b.env }, (e, stdout, stderr) =>
				res({ ok: !e, out: `${stdout}${stderr}`.trim() }),
			),
		);
	}

	test("a session has a /tmp of its own, and its files are found outside", async () => {
		const r = await run('echo hi > /tmp/a.txt; echo "$TMPDIR"; ls /tmp');
		assert.deepEqual(r, { ok: true, out: "/tmp\na.txt" });
		assert.equal(sandbox.outside("/tmp/a.txt", tmp), join(tmp, "a.txt"));
		assert.equal(readFileSync(join(tmp, "a.txt"), "utf8"), "hi\n");
		assert.equal(sandbox.outside(join(tree, "x"), tmp), join(tree, "x"));
	});

	test("secrets are not there, the rest of home is and cannot be written", async () => {
		for (const f of [
			".ssh/id",
			".netrc",
			".config/fox-runner/devices.json",
			".local/state/fox-runner/quota.json",
		]) {
			const r = await run(`cat "$HOME/${f}"`);
			assert.equal(r.ok, false, f);
			assert.doesNotMatch(r.out, /secret/);
		}
		assert.equal((await run('cat "$HOME/notes"')).out, "plain");
		for (const f of ["notes", ".bashrc", ".ssh/authorized_keys"])
			assert.equal((await run(`echo x >> "$HOME/${f}"`)).ok, false, f);
		assert.equal(readFileSync(join(home, "notes"), "utf8"), "plain");
	});

	test("a commit works, what git runs elsewhere cannot be changed", async () => {
		const c = await run(
			"echo 1 > new && git add new && git -c user.name=a -c user.email=a@example.com commit -qm one",
		);
		assert.ok(c.ok, c.out);
		assert.equal(git(tree, "log", "-1", "--format=%s").trim(), "one");
		for (const s of [
			"git config core.pager x",
			"git config --worktree core.pager x",
			'echo x > "$(git rev-parse --git-common-dir)/hooks/pre-commit"',
			"echo x > .git",
		])
			assert.equal((await run(s)).ok, false, s);
	});

	test("nothing but what is given is writable without a worktree", async () => {
		assert.equal((await run("echo 1 > x", { tree: undefined })).ok, false);
		const r = await run("echo 1 > given", { tree: undefined, rw: [tree] });
		assert.ok(r.ok, r.out);
	});

	test("a plain file named like a runner's dir is hidden too", async () => {
		const log = join(home, ".local/state/fox-runner.log");
		writeFileSync(log, "secret");
		const r = await run(`cat ${log}; echo ran`);
		rmSync(log);
		assert.ok(r.ok, r.out);
		assert.doesNotMatch(r.out, /secret/);
	});

	test("of claude's transcripts only its own project's can be written", async () => {
		const claudeDir = join(home, ".claude");
		const other = join(claudeDir, "projects/other/memory");
		mkdirSync(other, { recursive: true });
		const own = join(claudeDir, "projects", tree.replace(/[^A-Za-z0-9]/g, "-"));
		const r = await run(`echo 1 > ${own}/a.jsonl`, { claudeDir });
		assert.ok(r.ok, r.out);
		for (const p of [`${other}/x`, `${claudeDir}/projects/x`])
			assert.equal((await run(`echo 1 > ${p}`, { claudeDir })).ok, false, p);
	});

	test("what a script leaves running ends with it", async () => {
		const own = join(dir, "script-tmp");
		mkdirSync(own);
		const b = await sandbox.script(
			tree,
			["-c", "sleep 60 & echo done"],
			{ ...process.env, HOME: home },
			own,
		);
		// execFile waits for the output to close: the sleep would hold it open.
		const out = await new Promise<string>((res, rej) =>
			execFile(b.bin, b.args, { env: b.env, timeout: 20_000 }, (e, stdout) =>
				e ? rej(e) : res(stdout),
			),
		);
		assert.equal(out, "done\n");
	});

	test("a snapshot does not follow an index that is a link to a secret", async () => {
		const index = git(
			tree,
			"rev-parse",
			"--path-format=absolute",
			"--git-path",
			"index",
		).trim();
		const kept = readFileSync(index);
		// Read outside, this fails as an index; inside there is nothing there.
		writeFileSync(join(home, ".ssh/index"), "secret".repeat(20));
		rmSync(index);
		symlinkSync(join(home, ".ssh/index"), index);
		try {
			await snapshot(sandbox, tree, "job1");
		} finally {
			rmSync(index);
			writeFileSync(index, kept);
		}
	});

	test("a tree with read-only dirs is removed", async () => {
		const t = join(dir, "ro-tree");
		mkdirSync(join(t, "mod"), { recursive: true });
		writeFileSync(join(t, "mod/f"), "");
		chmodSync(join(t, "mod"), 0o500);
		await removeTree(t);
		assert.equal(readdirSync(dir).includes("ro-tree"), false);
	});

	test("the runner's secrets are not in the environment", async () => {
		const r = await run(
			"env",
			{},
			{
				CF_ACCESS_CLIENT_SECRET: "s3cret",
				SSH_AUTH_SOCK: "/run/s3cret",
				GH_TOKEN: "s3cret",
				KEPT: "yes",
			},
		);
		assert.match(r.out, /^KEPT=yes$/m);
		assert.doesNotMatch(r.out, /s3cret/);
	});

	test("no process of the machine is in reach", async () => {
		assert.equal((await run(`kill -0 ${process.pid}`)).ok, false);
		assert.equal((await run("systemctl --user list-units")).ok, false);
	});

	test("a Windows program cannot be started", {
		skip: !existsSync(CMD_EXE) && "not WSL",
	}, async () => {
		const r = await run(`timeout 20 ${CMD_EXE} /c echo reached`);
		assert.equal(r.ok, false);
		assert.doesNotMatch(r.out, /^reached/m);
	});

	test("without bwrap nothing runs", async () => {
		const path = process.env.PATH;
		process.env.PATH = join(dir, "nothing");
		try {
			assert.match((await sandbox.problem()) ?? "", /not installed/);
			await assert.rejects(run("true"), /not installed/);
		} finally {
			process.env.PATH = path;
		}
	});
});
