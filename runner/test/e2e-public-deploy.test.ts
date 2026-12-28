/**
 * FOX-281: deploy/deploy.sh on hosts laid out in other ways. The repo's real
 * script, with a temp home as the hub host's and stubs for what it would run
 * for real: sudo (keeps the unit it is told to install), systemctl, loginctl,
 * npm, sleep and, for a remote host, ssh and scp.
 */
import assert from "node:assert/strict";
import {
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { finishSeedDeploy } from "./fixtures/finish-world.ts";
import { treeOf } from "./fixtures/rename.ts";
import { git, gitRepo, type RunResult, run } from "./fixtures/util.ts";

const NVM_BIN = ".nvm/versions/node/v22.23.4/bin";
const DEFAULT_DIR = "workspace/fox";
const USER_UNITS = ".config/systemd/user";
/** Port 1: nothing listens there, the script's wait ends by itself. */
const ENV_FILE = "PORT=1\nOWNER_EMAILS=owner@example.com\n";

let tmp: string;
before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "public-deploy-"));
});
after(() => rm(tmp, { recursive: true, force: true }));

async function put(file: string, text: string, mode = 0o644) {
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, text);
	await chmod(file, mode);
}

interface Host {
	/** The hub host's home. */
	home: string;
	/** Its checkout, one commit behind. */
	checkout: string;
	/** The dir of its node and npm. */
	nodeBin: string;
	/** Runs deploy.sh from the work clone. */
	deploy(env?: Record<string, string>): Promise<RunResult>;
	/** What the stubs were called with. */
	calls(): Promise<string>;
	/** Both installed units, comments left out and %h filled in. */
	units(): Promise<{ hub: string; backup: string }>;
	/** The commit to deploy. */
	sha: string;
}

/**
 * A host with its checkout at `dir` and node at `nodeBin` (both under its
 * home, or absolute), and a clone to deploy from. `oldFiles`: what the
 * running commit has. `remote`: the host is another machine, reached by ssh.
 */
async function host(o: {
	dir: string;
	nodeBin: string;
	nodeOnPath?: boolean;
	remote?: boolean;
	oldFiles?: Record<string, string>;
}): Promise<Host> {
	const top = await mkdtemp(join(tmp, "h-"));
	const home = join(top, "home");
	const at = (p: string) => (p.startsWith("/") ? p : join(home, p));
	const checkout = at(o.dir);
	const nodeBin = at(o.nodeBin);
	await mkdir(home);
	const work = gitRepo(join(top, "work"), {
		"package-lock.json": "{}\n",
		".gitignore": "node_modules\n",
		...o.oldFiles,
	});
	const up = join(top, "up.git");
	git(top, "clone", "-q", "--bare", work, up);
	await mkdir(dirname(checkout), { recursive: true });
	git(top, "clone", "-q", "-o", "fox-sync", up, checkout);
	await mkdir(join(checkout, "node_modules"));
	await finishSeedDeploy(work);
	git(work, "add", ".");
	git(work, "commit", "-qm", "the version to deploy");
	git(work, "push", "-q", up, "main");
	await put(join(home, ".config/fox.env"), ENV_FILE, 0o600);

	const calls = join(top, "calls.log");
	await writeFile(calls, "");
	const etc = join(top, "etc");
	await mkdir(etc);
	const stub = (dir: string, name: string, body = "exit 0") =>
		put(
			join(dir, name),
			`#!/bin/bash\necho "${name} $*" >>${JSON.stringify(calls)}\n${body}\n`,
			0o755,
		);
	const bin = join(top, "bin");
	await stub(
		bin,
		"sudo",
		`if [[ $1 == install ]]; then cp "\${@: -2:1}" ${JSON.stringify(etc)}/"$(basename "\${@: -1}")"; fi`,
	);
	await stub(
		bin,
		"systemctl",
		"[[ $* == *is-active* ]] && echo active\nexit 0",
	);
	await stub(bin, "loginctl", "echo yes");
	await stub(bin, "sleep");
	await stub(bin, "scp", "exit 1");
	// The machine's own npm (if any) must not do the work.
	await stub(bin, "npm", 'echo "not this npm" >&2; exit 1');
	await put(
		join(nodeBin, "node"),
		`#!/bin/sh\nexec "${process.execPath}" "$@"\n`,
		0o755,
	);
	await put(
		join(nodeBin, "npm"),
		`#!/bin/bash\necho "real-npm $*" >>${JSON.stringify(calls)}\n`,
		0o755,
	);
	// On the PATH through a link, as a version manager's per-shell dir is.
	const shellBin = join(top, "shell-1");
	await symlink(nodeBin, shellBin);
	const path = [...(o.nodeOnPath ? [shellBin] : []), bin, "/usr/bin", "/bin"];
	// ssh joins its words with spaces and has the host's shell read them.
	await stub(
		bin,
		"ssh",
		o.remote
			? `[[ $1 == -G ]] && { echo "hostname $2"; exit 0; }
while [[ $1 == -* ]]; do shift 2; done
shift
cd ${JSON.stringify(home)} && HOME=${JSON.stringify(home)} exec bash -c "$*"`
			: "exit 255",
	);
	// A remote host is not the home of who deploys.
	const ownHome = o.remote ? join(top, "own-home") : home;
	await mkdir(ownHome, { recursive: true });
	return {
		home,
		checkout,
		nodeBin,
		sha: git(work, "rev-parse", "HEAD"),
		deploy: (env = {}) =>
			run("bash", ["deploy/deploy.sh"], {
				cwd: work,
				env: { HOME: ownHome, USER: "someone", PATH: path.join(":"), ...env },
			}),
		calls: () => readFile(calls, "utf8"),
		units: async () => {
			const read = async (f: string) =>
				(await readFile(f, "utf8"))
					.split("\n")
					.filter((l) => !/^\s*[#;]/.test(l))
					.join("\n")
					.replaceAll("%h", home);
			return {
				hub: await read(join(etc, "fox.service")),
				backup: await read(join(home, USER_UNITS, "fox-backup.service")),
			};
		},
	};
}

/** The deploy worked: the checkout moved, the host's own npm built, the unit restarted. */
async function assertDeployed(h: Host, r: RunResult) {
	assert.equal(r.code, 0, `${r.stdout}${r.stderr}`);
	assert.equal(git(h.checkout, "rev-parse", "HEAD"), h.sha);
	assert.equal(git(h.checkout, "status", "--porcelain"), "");
	const calls = await h.calls();
	assert.match(calls, /^real-npm run .*build:web/m);
	assert.match(calls, /^sudo systemctl restart fox$/m);
	assert.match(calls, /^systemctl --user enable .*fox-backup\.timer$/m);
	assert.doesNotMatch(r.stderr, /fox-backup\.timer not installed/);
	await readFile(join(h.home, USER_UNITS, "fox-backup.timer"));
}

/** Both units name `h`'s node and checkout and hold no placeholder. */
async function assertUnits(h: Host) {
	const { hub, backup } = await h.units();
	const line = (unit: string, key: string) =>
		unit.split("\n").find((l) => l.startsWith(`${key}=`));
	for (const unit of [hub, backup]) {
		assert.equal(
			line(unit, "WorkingDirectory"),
			`WorkingDirectory=${h.checkout}/hub`,
		);
		assert.doesNotMatch(unit, /@\w+@/, "a placeholder is left");
	}
	assert.equal(line(hub, "ExecStart"), `ExecStart=${h.nodeBin}/npm start`);
	assert.ok(
		line(hub, "Environment=PATH")
			?.slice("Environment=PATH=".length)
			.split(":")
			.includes(h.nodeBin),
		`the hub's PATH has ${h.nodeBin}:\n${hub}`,
	);
	assert.ok(
		line(backup, "ExecStart")?.startsWith(`ExecStart=${h.nodeBin}/node `),
		`the backup runs ${h.nodeBin}/node:\n${backup}`,
	);
	return { hub, backup };
}

/** Neither unit still names a place of the default layout. */
function assertNoDefaults(units: { hub: string; backup: string }) {
	for (const unit of [units.hub, units.backup]) {
		assert.ok(!unit.includes(DEFAULT_DIR), `${DEFAULT_DIR} in:\n${unit}`);
		assert.ok(!unit.includes(".nvm"), `.nvm in:\n${unit}`);
	}
}

test("DEPLOY_DIR and DEPLOY_NODE_BIN in deploy.env: the deploy works and both units run that node in that checkout [FOX-281 AC2]", async () => {
	const h = await host({
		dir: "apps/hub-app",
		nodeBin: join(await mkdtemp(join(tmp, "opt-")), "node-22/bin"),
	});
	await put(
		join(h.home, ".config/fox/deploy.env"),
		`DEPLOY_HOST=local\nDEPLOY_DIR=apps/hub-app\nDEPLOY_NODE_BIN=${h.nodeBin}\n`,
	);
	await assertDeployed(h, await h.deploy());
	assertNoDefaults(await assertUnits(h));
});

test("the settings in the environment, for a host reached by ssh: an absolute checkout, and a node dir under that host's home [FOX-281 AC2]", async () => {
	const h = await host({
		dir: join(await mkdtemp(join(tmp, "srv-")), "hub-app"),
		nodeBin: "tools/node/bin",
		remote: true,
	});
	const r = await h.deploy({
		DEPLOY_HOST: "hub-host.example",
		DEPLOY_DIR: h.checkout,
		DEPLOY_NODE_BIN: "tools/node/bin",
	});
	await assertDeployed(h, r);
	assertNoDefaults(await assertUnits(h));
});

test("without DEPLOY_NODE_BIN and without the nvm dir, the node on the host's PATH is used and named in both units [FOX-281 AC2]", async () => {
	const h = await host({
		dir: "apps/hub-app",
		nodeBin: "tools/node/bin",
		nodeOnPath: true,
	});
	await put(
		join(h.home, ".config/fox/deploy.env"),
		"DEPLOY_HOST=local\nDEPLOY_DIR=apps/hub-app\n",
	);
	await assertDeployed(h, await h.deploy());
	assertNoDefaults(await assertUnits(h));
});

test("a host with the default layout and no new setting, its backup units still links into the checkout: the deploy works twice, hub.db and the env file are untouched, the checkout stays clean, the units name the default places [FOX-281 AC3]", async () => {
	const h = await host({
		dir: DEFAULT_DIR,
		nodeBin: NVM_BIN,
		oldFiles: {
			"deploy/fox-backup.service": `[Service]\nType=oneshot\nWorkingDirectory=%h/${DEFAULT_DIR}/hub\nExecStart=%h/${NVM_BIN}/node ../deploy/backup-db.mjs\n`,
			"deploy/fox-backup.timer": "[Timer]\nOnCalendar=daily\n",
		},
	});
	const units = join(h.home, USER_UNITS);
	await mkdir(units, { recursive: true });
	for (const f of ["fox-backup.service", "fox-backup.timer"])
		await symlink(join(h.checkout, "deploy", f), join(units, f));
	const state = join(h.home, ".local/state/fox");
	await put(join(state, "hub.db"), "the tickets\0of this hub", 0o600);
	await put(join(state, "backup/hub-2026-01-02.db"), "a snapshot", 0o600);
	const before = await treeOf(state);
	for (const round of ["first", "second"]) {
		const r = await h.deploy({ DEPLOY_HOST: "local" });
		await assertDeployed(h, r);
		await assertUnits(h);
		assert.deepEqual(await treeOf(state), before, `${round}: hub.db`);
		assert.equal(
			await readFile(join(h.home, ".config/fox.env"), "utf8"),
			ENV_FILE,
			`${round}: the env file`,
		);
	}
});
