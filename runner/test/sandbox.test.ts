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
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { shareConfig } from "../src/claude-config.ts";
import { type Box, removeTree, Sandbox } from "../src/sandbox.ts";
import { pushTestRef, snapshot } from "../src/test-job.ts";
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
	async function run(
		script: string,
		box: Partial<Box> = {},
		env = {},
		by = sandbox,
	) {
		const b = await by.wrap(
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
		writeFileSync(join(home, ".ssh/index"), "secret".repeat(20));
		rmSync(index);
		symlinkSync(join(home, ".ssh/index"), index);
		try {
			await assert.rejects(snapshot(sandbox, tree, "job1"), /is a link/);
		} finally {
			rmSync(index);
			writeFileSync(index, kept);
		}
	});

	test("when the runner pushes a snapshot, no hook runs what is in the worktree", async () => {
		const repo = join(home, "work/fox");
		const mark = join(dir, "hook-ran");
		const remote = join(dir, "remote.git");
		git(repo, "init", "-q", "--bare", remote);
		git(repo, "remote", "add", "fox-sync", remote);
		git(repo, "config", "core.hooksPath", ".husky/_");
		// The clone's own hook runs, among the clone's files, not the session's.
		const own = join(repo, ".git/hooks/pre-push");
		mkdirSync(join(repo, ".git/hooks"), { recursive: true });
		writeFileSync(own, `#!/bin/sh\npwd > ${dir}/pushed-in\nsh ./check.sh\n`, {
			mode: 0o755,
		});
		writeFileSync(join(tree, "check.sh"), `touch ${mark}\n`);
		writeFileSync(join(repo, "check.sh"), "exit 0\n");
		mkdirSync(join(tree, ".husky/_"), { recursive: true });
		for (const h of ["pre-push", "reference-transaction", "post-index-change"])
			writeFileSync(join(tree, ".husky/_", h), `#!/bin/sh\ntouch ${mark}\n`, {
				mode: 0o755,
			});
		try {
			const head = git(tree, "rev-parse", "HEAD").trim();
			await pushTestRef(tree, head, "job3");
			assert.match(git(remote, "for-each-ref"), /refs\/fox\/test\/job3/);
			assert.equal(existsSync(mark), false);
			// Named, not unset: the machine's own git config may turn hooks off.
			git(repo, "config", "core.hooksPath", join(repo, ".git/hooks"));
			await pushTestRef(tree, head, "job4");
			assert.equal(readFileSync(join(dir, "pushed-in"), "utf8"), `${repo}\n`);
			assert.equal(existsSync(mark), false);
		} finally {
			rmSync(own);
			rmSync(join(tree, "check.sh"));
			rmSync(join(repo, "check.sh"));
			rmSync(join(tree, ".husky"), { recursive: true });
		}
	});

	test("an image is read only from the session's own places, links followed", async () => {
		writeFileSync(join(tmp, "own.png"), "x");
		writeFileSync(join(tree, "own.png"), "x");
		symlinkSync(join(state, "quota.json"), join(tmp, "link.png"));
		const at = (p: string) => sandbox.readable(p, tmp, [tree]);
		assert.equal(await at("/tmp/own.png"), join(tmp, "own.png"));
		assert.equal(await at(join(tree, "own.png")), join(tree, "own.png"));
		for (const p of [
			"/tmp/link.png",
			"/tmp/../etc/hostname",
			join(home, "notes"),
		])
			await assert.rejects(at(p), /is not in your worktree/, p);
		rmSync(join(tree, "own.png"));
	});

	test("a config dir of the runner's own is hidden from scripts, not from its sessions", async () => {
		const ownClaudeDir = join(home, ".claude-work");
		mkdirSync(ownClaudeDir);
		writeFileSync(join(ownClaudeDir, ".credentials.json"), "secret");
		const box = new Sandbox({
			home,
			configDir: join(home, ".config/fox-runner"),
			stateDir: state,
			ownClaudeDir,
		});
		const read = `cat ${ownClaudeDir}/.credentials.json`;
		const script = await run(read, {}, {}, box);
		assert.equal(script.ok, false);
		assert.doesNotMatch(script.out, /secret/);
		const session = await run(
			`${read} && echo new > ${ownClaudeDir}/.credentials.json`,
			{ claudeDir: ownClaudeDir },
			{},
			box,
		);
		assert.deepEqual(session, { ok: true, out: "secret" });
	});

	test("other accounts' config dirs and .claude.json are hidden, also a new one (FOX-107)", async () => {
		const other = join(home, ".claude-b");
		mkdirSync(other, { recursive: true });
		writeFileSync(join(other, ".credentials.json"), "secret");
		const json = join(home, ".claude.json");
		writeFileSync(json, "secret");
		const seen = run(
			`cat ${other}/.credentials.json ${json}; touch /tmp/up; sleep 1; cat ${json}; ls -A ${home}`,
		);
		while (!existsSync(join(tmp, "up")))
			await new Promise((r) => setTimeout(r, 20));
		// As claude writes it: a new file in the old one's place.
		writeFileSync(`${json}.tmp`, "secret");
		renameSync(`${json}.tmp`, json);
		const { out } = await seen;
		assert.doesNotMatch(out, /secret/);
		assert.match(out, /^notes$/m, "the rest of home is there");
		rmSync(json);
	});

	test("logins that are links into dotfiles, and a linked cache, work and stay hidden", async () => {
		const base = mkdtempSync(join(dir, "dotfiles-"));
		const dots = join(base, "dots");
		mkdirSync(join(dots, "claude-b"), { recursive: true });
		mkdirSync(join(dots, "cache"));
		writeFileSync(join(dots, "claude.json"), "secret");
		writeFileSync(join(dots, "claude-b/.credentials.json"), "secret");
		symlinkSync("dots/claude.json", join(base, ".claude.json"));
		symlinkSync(join(dots, "claude-b"), join(base, ".claude-b"));
		symlinkSync(join(dots, "cache"), join(base, ".cache"));
		const box = new Sandbox({
			home: base,
			configDir: join(base, "c"),
			stateDir: join(base, "s"),
		});
		const r = await run(
			`cat ${base}/.claude.json ${base}/.claude-b/.credentials.json ${dots}/claude.json; touch ${base}/.cache/x && echo ran`,
			{},
			{},
			box,
		);
		assert.match(r.out, /ran/);
		assert.doesNotMatch(r.out, /secret/);
	});

	test("nothing Grok obeys later can be written in its home, its state can", async () => {
		const grokDir = join(home, ".grok-agent");
		mkdirSync(grokDir);
		for (const f of [
			"config.toml",
			"managed_config.toml",
			"requirements.toml",
			"mcp.json",
			"hooks/a.json",
			"agents/a.md",
			"bundled/a",
			"vendor/rg",
		]) {
			const r = await run(`echo x > ${grokDir}/${f}`, { grokDir });
			assert.equal(r.ok, false, f);
		}
		const r = await run(
			`cd ${grokDir} && echo x > memory-v2/a && mkdir -p sessions && echo x > t && mv t auth.json`,
			{ grokDir },
		);
		assert.ok(r.ok, r.out);
		assert.deepEqual(readdirSync(join(grokDir, "memory-v2")), []);
		assert.equal(readFileSync(join(grokDir, "auth.json"), "utf8"), "x\n");
	});

	test("no state dir or history of an agent CLI can become a link that one outside writes through", async () => {
		const claudeDir = join(home, ".claude");
		const grokDir = join(home, ".grok-links");
		mkdirSync(grokDir);
		for (const [at, box] of [
			[join(claudeDir, "history.jsonl"), { claudeDir }],
			[join(claudeDir, "plans"), { claudeDir }],
			[join(claudeDir, "todos"), { claudeDir }],
			[join(grokDir, "sessions"), { grokDir }],
			[join(grokDir, "logs"), { grokDir }],
		] as const) {
			const r = await run(
				`rm -rf ${at}; mv ${at} ${at}.old; ln -sfn ${home}/notes ${at}; [ ! -L ${at} ] && echo kept`,
				box,
			);
			assert.match(r.out, /kept/, at);
		}
		const r = await run(
			`echo a >> ${claudeDir}/history.jsonl && echo x > ${claudeDir}/plans/p.md && echo x > ${claudeDir}/t && mv ${claudeDir}/t ${claudeDir}/.credentials.json`,
			{ claudeDir },
		);
		assert.ok(r.ok, r.out);
		// One in a place that has to stay replaceable is found at the next look.
		const left = join(claudeDir, ".last-cleanup");
		symlinkSync(join(home, "notes"), left);
		try {
			assert.match((await sandbox.problem()) ?? "", /last-cleanup is a link/);
			await assert.rejects(run("true", { claudeDir }), /is a link/);
		} finally {
			rmSync(left);
		}
	});

	test("a new Grok home gets the machine's rg", async () => {
		const grokDir = join(home, ".grok-new");
		mkdirSync(grokDir);
		mkdirSync(join(home, ".grok/vendor"), { recursive: true });
		writeFileSync(join(home, ".grok/vendor/rg"), "the rg");
		const r = await run(`cat ${grokDir}/vendor/rg`, { grokDir });
		assert.match(r.out, /the rg/);
	});

	test("browsers cannot be planted where there are none yet", async () => {
		const at = join(home, ".cache/ms-playwright");
		rmSync(at, { recursive: true, force: true });
		const r = await run(`mkdir -p ${at}/chromium-1`);
		assert.equal(r.ok, false);
		assert.deepEqual(readdirSync(at), []);
	});

	test("cargo's caches are made and writable with a fresh Rust, the rest of ~/.cargo is not, and without Rust nothing is made", async () => {
		const cargo = join(home, ".cargo");
		await run("true");
		assert.ok(!existsSync(cargo));
		mkdirSync(join(cargo, "bin"), { recursive: true });
		const filled = await run(
			"mkdir -p ~/.cargo/registry ~/.cargo/git && echo a >~/.cargo/registry/f && echo b >~/.cargo/git/f",
		);
		assert.ok(filled.ok, filled.out);
		assert.equal(readFileSync(join(cargo, "registry/f"), "utf8"), "a\n");
		assert.equal(readFileSync(join(cargo, "git/f"), "utf8"), "b\n");
		assert.ok(!(await run("echo >~/.cargo/bin/evil")).ok);
		assert.ok(!(await run("echo >~/.cargo/config.toml")).ok);
		assert.deepEqual(readdirSync(cargo).sort(), ["bin", "git", "registry"]);
		assert.deepEqual(readdirSync(join(cargo, "bin")), []);
	});

	test("a protected entry that is a link is refused, what the runner shares with another account is read-only", async () => {
		const base = mkdtempSync(join(dir, "links-"));
		const shared = join(base, ".claude");
		mkdirSync(shared);
		writeFileSync(join(base, "dotfile"), "{}");
		const box = new Sandbox({
			home: base,
			configDir: join(base, "c"),
			stateDir: join(base, "s"),
		});
		assert.equal(await box.problem(), undefined);
		for (const name of ["settings.json", "projects"]) {
			symlinkSync("../dotfile", join(shared, name));
			assert.match((await box.problem()) ?? "", /is a link/, name);
			await assert.rejects(run("true", { claudeDir: shared }, {}, box), name);
			rmSync(join(shared, name));
		}
		const own = join(home, ".claude-links");
		mkdirSync(join(home, ".claude"), { recursive: true });
		writeFileSync(join(home, ".claude/settings.json"), "{}");
		mkdirSync(join(home, ".claude/skills/one"), { recursive: true });
		await shareConfig(own, join(home, ".claude"), () => {}, join(dir, "r"));
		const r = await run(`cat ${own}/settings.json; ls ${own}/skills/one/`, {
			claudeDir: own,
		});
		assert.deepEqual(r, { ok: true, out: "{}" });
		for (const cmd of [
			`echo x > ${own}/settings.json`,
			`rm -f ${own}/settings.json`,
			`mv ${own}/skills ${own}/old`,
			`rm ${own}/skills/one`,
			`touch ${own}/plugins/x`,
		])
			assert.equal((await run(cmd, { claudeDir: own })).ok, false, cmd);
		rmSync(join(own, "settings.json"));
		symlinkSync(join(home, "notes"), join(own, "settings.json"));
		await assert.rejects(run("true", { claudeDir: own }), /is a link/);
	});

	test("in a new config dir the session's shell snapshots are its own too", async () => {
		const claudeDir = join(home, ".claude-new");
		const r = await run(`echo x > ${claudeDir}/shell-snapshots/s.sh`, {
			claudeDir,
		});
		assert.ok(r.ok, r.out);
		assert.deepEqual(readdirSync(join(claudeDir, "shell-snapshots")), []);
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
