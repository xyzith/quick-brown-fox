/**
 * FOX-315: deploy/deploy.sh installs the hub as a systemd user unit and moves
 * a host off its old system unit. The repo's real script with a temp home as
 * the hub host's; systemctl, sudo, loginctl and rm are one stateful fake (the
 * state is a JSON file), so nothing reaches the machine's own systemd or /etc.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { finishSeedDeploy } from "./fixtures/finish-world.ts";
import { treeOf } from "./fixtures/rename.ts";
import { git, gitRepo, putFile, type RunResult, run } from "./fixtures/util.ts";

const OLD_UNIT = "/etc/systemd/system/fox.service";
const USER_UNITS = ".config/systemd/user";

interface UnitState {
	active: boolean;
	enabled: boolean;
}

/** What the fake keeps; the user units' files are the real ones under the temp home. */
interface HostState {
	/** What sudo runs without a password: anything, nothing, or these commands. */
	sudo: "all" | "none" | string[];
	/** The system manager's fox.service; `file`: it is at OLD_UNIT. */
	system: UnitState & { file: boolean };
	/** The user manager's units by full name; `loaded`: the text it last read. */
	user: Record<string, UnitState & { loaded?: string }>;
	/** What changed, in order: 「system stop fox.service」. */
	effects: string[];
	/** What must never happen, or what the fake does not know. */
	problems: string[];
}

/** The fake, run as `node fake.mjs <state file> <calls file> <command> <args…>`. */
const FAKE = String.raw`
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const OLD = "/etc/systemd/system/fox.service";
const FOX = "fox.service";
const [stateFile, callsFile, cmd, ...args] = process.argv.slice(2);
const root = process.env.FAKE_ROOT === "1";
const s = JSON.parse(readFileSync(stateFile, "utf8"));
if (!root) appendFileSync(callsFile, [cmd, ...args].join(" ") + "\n");

const out = (t) => process.stdout.write(t + "\n");
const err = (t) => process.stderr.write(t + "\n");
function end(code) {
	writeFileSync(stateFile, JSON.stringify(s));
	process.exit(code);
}
function unknown(what) {
	s.problems.push("the fake does not know: " + what);
	err("fake: not supported: " + what);
	end(1);
}

/** Splits options (those in valued take a value) from the rest. */
function parse(list, valued) {
	const opts = [];
	const rest = [];
	for (let i = 0; i < list.length; i++) {
		const a = list[i];
		if (a === "--") {
			rest.push(...list.slice(i + 1));
			break;
		}
		if (a.startsWith("--")) {
			const eq = a.indexOf("=");
			if (eq > 0) opts.push([a.slice(0, eq), a.slice(eq + 1)]);
			else opts.push([a, valued.includes(a) ? list[++i] : ""]);
		} else if (/^-./.test(a)) {
			for (let j = 1; j < a.length; j++) {
				const o = "-" + a[j];
				if (!valued.includes(o)) opts.push([o, ""]);
				else {
					opts.push([o, a.slice(j + 1) || list[++i]]);
					break;
				}
			}
		} else rest.push(a);
	}
	return { opts, rest, has: (...n) => opts.some(([o]) => n.includes(o)) };
}

function systemctl() {
	const { opts, rest, has } = parse(args, [
		"-p", "-P", "-n", "-o", "-t", "-s", "-H", "-M",
		"--property", "--lines", "--output", "--type", "--state", "--signal",
	]);
	if (has("--version")) {
		out("systemd 257 (257)");
		return 0;
	}
	const user = has("--user");
	if (user && root) {
		err("Failed to connect to user scope bus: $DBUS_SESSION_BUS_ADDRESS not defined");
		return 1;
	}
	const quiet = has("-q", "--quiet");
	const [verb = "list-units", ...names] = rest;
	const units = names.map((n) => (/\.\w+$/.test(n) ? n : n + ".service"));
	const scope = user ? "user" : "system";
	const dir = join(process.env.HOME, ".config/systemd/user");

	const path = (u) => (user ? join(dir, u) : "/etc/systemd/system/" + u);
	const onDisk = (u) => (user ? existsSync(path(u)) : u === FOX && s.system.file);
	const textOf = (u) =>
		user ? readFileSync(path(u), "utf8") : "[Service]\nExecStart=/old/npm start\n";
	/** Its state, or a blank one that is not stored. */
	const of = (u) =>
		(user ? s.user[u] : u === FOX ? s.system : undefined) ??
		{ active: false, enabled: false };
	const known = (u) => onDisk(u) || of(u).active;
	const fileState = (u) =>
		!onDisk(u) ? "" : of(u).enabled ? "enabled" : "disabled";
	const activeState = (u) => (of(u).active ? "active" : "inactive");

	const own = (u) => {
		if (!user) return s.system;
		s.user[u] ??= { active: false, enabled: false };
		return s.user[u];
	};
	const effect = (what, u) => s.effects.push([scope, what, u].join(" "));
	const reload = () => {
		if (!user) return;
		for (const [u, st] of Object.entries(s.user))
			if (onDisk(u)) st.loaded = textOf(u);
			else delete st.loaded;
	};
	const stop = (u) => {
		if (!of(u).active) return;
		own(u).active = false;
		effect("stop", u);
	};
	const start = (u) => {
		const st = own(u);
		if (user) {
			st.loaded ??= textOf(u);
			if (st.loaded !== textOf(u))
				s.problems.push(u + " started from an old unit text (no daemon-reload)");
			if (u === FOX && s.system.file)
				s.problems.push("the user unit started while the old system unit exists");
		}
		st.active = true;
		effect("start", u);
		if (s.system.active && s.user[FOX]?.active)
			s.problems.push("the system and the user fox.service are both active");
	};

	switch (verb) {
		case "show": {
			const props = opts
				.filter(([o]) => ["-p", "-P", "--property"].includes(o))
				.flatMap(([, v]) => v.split(","));
			const bare = has("--value", "-P");
			const print = (all) => {
				for (const [k, v] of Object.entries(all))
					if (!props.length || props.includes(k)) out(bare ? v : k + "=" + v);
			};
			if (!units.length) print({ Version: "257", SystemState: "running" });
			units.forEach((u, i) => {
				if (i) out("");
				print({
					Id: u,
					LoadState: known(u) ? "loaded" : "not-found",
					ActiveState: activeState(u),
					SubState: of(u).active ? "running" : "dead",
					FragmentPath: known(u) ? path(u) : "",
					UnitFileState: fileState(u),
					MainPID: of(u).active ? "4242" : "0",
				});
			});
			return 0;
		}
		case "is-active":
			for (const u of units) if (!quiet) out(activeState(u));
			if (units.some((u) => of(u).active)) return 0;
			return units.some(known) ? 3 : 4;
	}

	const changing = [
		"daemon-reload", "enable", "reenable", "disable", "start", "stop",
		"restart", "reload-or-restart", "try-restart", "reset-failed",
	];
	if (!changing.includes(verb)) unknown("systemctl " + args.join(" "));
	if (!user && !root) {
		err("Failed to " + verb + ": Interactive authentication required.");
		return 1;
	}
	if (verb === "daemon-reload") {
		reload();
		return 0;
	}
	if (verb === "reset-failed") return 0;
	for (const u of units) {
		// disable still drops the link of a unit whose file is gone.
		const there =
			verb === "stop" ? known(u) : onDisk(u) || (verb === "disable" && of(u).enabled);
		if (!there) {
			err("Failed to " + verb + " " + u + ": Unit " + u + " not found.");
			return verb === "stop" || verb.includes("start") ? 5 : 1;
		}
	}
	const now = has("--now");
	for (const u of units)
		if (verb === "enable" || verb === "reenable") {
			if (user && !/^WantedBy=\S/m.test(textOf(u)))
				err("The unit files have no installation config (WantedBy=...).");
			else if (!of(u).enabled) {
				own(u).enabled = true;
				effect("enable", u);
			}
			reload();
			if (now && !of(u).active) start(u);
		} else if (verb === "disable") {
			if (of(u).enabled) {
				own(u).enabled = false;
				effect("disable", u);
			}
			reload();
			if (now) stop(u);
		} else if (verb === "stop") stop(u);
		else if (verb === "start") {
			if (!of(u).active) start(u);
		} else if (verb !== "try-restart" || of(u).active) {
			stop(u);
			start(u);
		}
	return 0;
}

function sudo() {
	const [flag, name, ...rest] = args;
	// The only form deploy.sh uses: sudo -n <command> <args>.
	if (flag !== "-n" || !["systemctl", "rm"].includes(name))
		unknown("sudo " + args.join(" "));
	if (s.sudo !== "all" && !s.sudo.includes(name)) {
		err("sudo: a password is required");
		return 1;
	}
	const r = spawnSync(name, rest, {
		env: { ...process.env, FAKE_ROOT: "1" },
		stdio: "inherit",
	});
	process.exit(r.status ?? 1); // the child wrote the state
}

/** Only called when the old unit's path is among the arguments. */
function rmOld() {
	const { rest, has } = parse(args, []);
	if (rest.some((f) => f !== OLD)) unknown("rm " + args.join(" "));
	if (!s.system.file) {
		if (has("-f", "--force")) return 0;
		err("rm: cannot remove '" + OLD + "': No such file or directory");
		return 1;
	}
	if (!root) {
		err("rm: cannot remove '" + OLD + "': Permission denied");
		return 1;
	}
	s.system.file = false;
	s.effects.push("system remove " + FOX);
	return 0;
}

function loginctl() {
	const { has } = parse(args, ["-p", "-P", "--property"]);
	if (args.includes("show-user"))
		out(has("-P", "--value") ? "yes" : "Linger=yes");
	return 0;
}

end({ systemctl, sudo, rm: rmOld, loginctl }[cmd]());
`;

let tmp: string;
before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "deploy-user-unit-"));
});
after(() => rm(tmp, { recursive: true, force: true }));

/**
 * A hub host (this machine: DEPLOY_HOST=local) with its checkout one commit
 * behind the clone it is deployed from. `old`: the hub still runs there as
 * the system unit. `sudo`: see HostState.
 */
async function hubHost(o: { old: boolean; sudo: HostState["sudo"] }) {
	const top = await mkdtemp(join(tmp, "h-"));
	const home = join(top, "home");
	const checkout = join(home, "workspace/fox");
	const nodeBin = join(home, ".nvm/versions/node/v22.23.4/bin");
	const work = gitRepo(join(top, "work"), {
		"package-lock.json": '{"old":1}\n',
		".gitignore": "node_modules\n",
	});
	const up = join(top, "up.git");
	git(top, "clone", "-q", "--bare", work, up);
	await mkdir(dirname(checkout), { recursive: true });
	git(top, "clone", "-q", "-o", "fox-sync", up, checkout);
	await mkdir(join(checkout, "node_modules"));
	await finishSeedDeploy(work);
	/** Commits what is in the work clone and pushes it; its hash. */
	const release = (what: string) => {
		git(work, "add", ".");
		git(work, "commit", "-qm", what);
		git(work, "push", "-q", up, "main");
		return git(work, "rev-parse", "HEAD");
	};
	const sha = release("the version to deploy");
	// Port 1: nothing listens there, the script's wait ends by itself.
	await putFile(join(home, ".config/fox.env"), "PORT=1\n", 0o600);
	await putFile(
		join(home, USER_UNITS, "fox-backup.timer"),
		"[Timer]\nOnCalendar=weekly\n[Install]\nWantedBy=timers.target\n",
	);

	const stateFile = join(top, "state.json");
	const callsFile = join(top, "calls.log");
	const first: HostState = {
		sudo: o.sudo,
		system: { file: o.old, active: o.old, enabled: o.old },
		user: { "fox-backup.timer": { active: true, enabled: true } },
		effects: [],
		problems: [],
	};
	await writeFile(stateFile, JSON.stringify(first));
	await writeFile(callsFile, "");
	const fake = join(top, "fake.mjs");
	await writeFile(fake, FAKE);
	const bin = join(top, "bin");
	const script = (dir: string, name: string, body: string) =>
		putFile(join(dir, name), `#!/bin/bash\n${body}\n`, 0o755);
	const callFake = (name: string) =>
		`exec "${process.execPath}" "${fake}" "${stateFile}" "${callsFile}" ${name} "$@"`;
	for (const name of ["systemctl", "sudo", "loginctl"])
		await script(bin, name, callFake(name));
	await script(
		bin,
		"rm",
		`for a; do [[ $a == ${OLD_UNIT} ]] && ${callFake("rm")}; done\nexec /bin/rm "$@"`,
	);
	await script(bin, "sleep", "exit 0");
	for (const name of ["ssh", "scp", "npm"])
		await script(bin, name, `echo "not this ${name}" >&2; exit 1`);
	await script(nodeBin, "node", `exec "${process.execPath}" "$@"`);
	await script(nodeBin, "npm", `echo "npm $*" >>"${callsFile}"`);

	return {
		home,
		checkout,
		sha,
		release: async (file: string) => {
			await writeFile(join(work, file), "next\n");
			return release(file);
		},
		deploy: (): Promise<RunResult> =>
			run("bash", ["deploy/deploy.sh"], {
				cwd: work,
				env: {
					HOME: home,
					USER: "someone",
					PATH: `${bin}:/usr/bin:/bin`,
					DEPLOY_HOST: "local",
				},
			}),
		state: async () =>
			JSON.parse(await readFile(stateFile, "utf8")) as HostState,
		/** Every command called so far, one a line; those sudo ran are not repeated. */
		calls: async () => (await readFile(callsFile, "utf8")).split("\n"),
		/** Forgets the calls and effects so far. */
		forget: async () => {
			const s = JSON.parse(await readFile(stateFile, "utf8")) as HostState;
			await writeFile(stateFile, JSON.stringify({ ...s, effects: [] }));
			await writeFile(callsFile, "");
		},
	};
}
type HubHost = Awaited<ReturnType<typeof hubHost>>;

const sudoCalls = async (h: HubHost) =>
	(await h.calls()).filter((l) => l.startsWith("sudo"));

/** The deploy worked: `sha` is checked out and the hub (re)started as an enabled user unit. */
async function assertUserUnitRuns(h: HubHost, r: RunResult, sha: string) {
	assert.equal(r.code, 0, `${r.stdout}${r.stderr}`);
	assert.equal(git(h.checkout, "rev-parse", "HEAD"), sha);
	assert.equal(git(h.checkout, "status", "--porcelain"), "");
	const s = await h.state();
	assert.deepEqual(s.problems, []);
	const fox = s.user["fox.service"];
	assert.ok(fox, "the user manager has fox.service");
	assert.equal(fox.enabled, true, "enabled");
	assert.equal(fox.active, true, "active");
	assert.ok(s.effects.includes("user start fox.service"), "(re)started");
	assert.deepEqual(s.system, { file: false, active: false, enabled: false });
}

/** What a refused deploy must leave as it was. */
async function snapshot(h: HubHost) {
	const { system, user, effects } = await h.state();
	/** Each file's hash: a failure prints them all. */
	const hashes = async (dir: string) =>
		Object.fromEntries(
			Object.entries(await treeOf(dir))
				.filter(([f]) => !f.startsWith(".git/"))
				.map(([f, hex]) => [f, createHash("sha1").update(hex).digest("hex")]),
		);
	return {
		head: git(h.checkout, "rev-parse", "HEAD"),
		branch: git(h.checkout, "symbolic-ref", "HEAD"),
		refs: git(h.checkout, "for-each-ref"),
		files: await hashes(h.checkout),
		userUnits: await hashes(join(h.home, USER_UNITS)),
		system,
		user,
		effects,
	};
}

/** The deploy is refused with the commands to run by hand, and nothing changed. */
async function assertRefusedUntouched(h: HubHost) {
	// `git clean` would take it.
	await writeFile(join(h.checkout, "untracked.txt"), "mine\n");
	const was = await snapshot(h);
	const r = await h.deploy();
	const output = `${r.stdout}${r.stderr}`;
	assert.notEqual(r.code, 0, `the deploy went through:\n${output}`);
	assert.deepEqual(await snapshot(h), was);
	assert.deepEqual((await h.state()).problems, []);
	assert.deepEqual(
		(await h.calls()).filter((l) => l.startsWith("npm")),
		[],
		"no npm run",
	);
	assert.match(output, /sudo .*systemctl .*\b(?:disable|stop)\b.*\bfox\b/);
	assert.match(output, /sudo .*\brm\b.*\/etc\/systemd\/system\/fox\.service\b/);
}

test("a host without the old system unit: fox.service is installed, enabled and restarted as a user unit, without sudo [FOX-315 AC1]", async () => {
	const h = await hubHost({ old: false, sudo: "all" });
	const r = await h.deploy();
	assert.deepEqual(await sudoCalls(h), []);
	await assertUserUnitRuns(h, r, h.sha);

	const text = await readFile(join(h.home, USER_UNITS, "fox.service"), "utf8");
	const lines = text
		.split("\n")
		.filter((l) => !/^\s*[#;]/.test(l))
		.map((l) => l.trim().replaceAll("%h", h.home));
	assert.doesNotMatch(lines.join("\n"), /@\w+@/, "a placeholder is left");
	assert.deepEqual(
		lines.filter((l) => /^(User|Group)=/.test(l)),
		[],
		"a user unit cannot switch user",
	);
	for (const l of [
		"WantedBy=default.target",
		"NoNewPrivileges=true",
		"PrivateTmp=true",
		"RestartPreventExitStatus=78",
		`WorkingDirectory=${h.checkout}/hub`,
		`EnvironmentFile=${h.home}/.config/fox.env`,
	])
		assert.ok(lines.includes(l), `${l} in:\n${text}`);
});

test("a host with the old system unit and passwordless sudo: it is stopped, disabled and removed before the user unit starts; the next deploy calls no sudo [FOX-315 AC2]", async () => {
	const h = await hubHost({ old: true, sudo: "all" });
	await assertUserUnitRuns(h, await h.deploy(), h.sha);
	const { effects } = await h.state();
	const at = (what: string) => {
		const i = effects.indexOf(`${what} fox.service`);
		assert.notEqual(i, -1, `${what} in: ${effects.join(", ")}`);
		return i;
	};
	const removed = at("system remove");
	assert.ok(at("system stop") < removed, effects.join(", "));
	assert.ok(at("system disable") < removed, effects.join(", "));
	assert.ok(removed < at("user start"), effects.join(", "));

	await h.forget();
	const next = await h.release("next.txt");
	const r = await h.deploy();
	assert.deepEqual(await sudoCalls(h), []);
	await assertUserUnitRuns(h, r, next);
});

test("a host with the old system unit and no passwordless sudo: the deploy fails with the commands to run by hand; the checkout and the running hub are untouched [FOX-315 AC3]", async () => {
	await assertRefusedUntouched(await hubHost({ old: true, sudo: "none" }));
});

test("the same when passwordless sudo covers only install and systemctl, as the README used to ask: rm would fail halfway [FOX-315 AC3]", async () => {
	await assertRefusedUntouched(
		await hubHost({ old: true, sudo: ["install", "systemctl"] }),
	);
});
