/**
 * The FOX-316 world (ticket sessions, `.fox/` scripts and the weekly check in
 * a bubblewrap sandbox), on the FOX-68 one (`finish-world.ts`): only NOVA
 * runs, as a process of its own whose HOME is a temp home laid out like a
 * real one, with made-up secrets in it. The real `bwrap` of this machine is
 * used; nothing outside the temp dir is read or written.
 *
 * What a session does is a bash script fake claude really runs (`SH`), so
 * every result is what the script got, and the disk is looked at from here.
 */
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DeviceClient } from "../../src/devtools/device.ts";
import { jwt } from "./access.ts";
import {
	type FinishWorld,
	finishDevice,
	finishReady,
	finishTeardown,
	finishWorld,
} from "./finish-world.ts";
import { runningOn, sessionOut } from "./reassign.ts";
import { treeOf } from "./rename.ts";
import { jsonLines } from "./turns.ts";
import { putFile, run, waitFor } from "./util.ts";

const FAKE = fileURLToPath(new URL("./fake-claude.mjs", import.meta.url));
const PROC = fileURLToPath(new URL("./runner-proc.mjs", import.meta.url));

export interface Secret {
	name: string;
	/** Relative to the home. */
	file: string;
	/** Text only this file has. */
	needle: string;
}

export interface SandboxWorld extends FinishWorld {
	home: string;
	/** NOVA's clone of the listed repo. */
	clone: string;
	secrets: Secret[];
	proc?: ChildProcess;
	/** The runner's output, over every start. */
	out: string[];
}

/** In the runner's own env only: what its env file gives `fox-runner serve`. */
export const ENV_SECRET = "made-up-access-secret-in-env";

const PLANTED: [name: string, file: string][] = [
	["ssh-key", ".ssh/id_ed25519"],
	["ssh-config", ".ssh/config"],
	["gh-login", ".config/gh/hosts.yml"],
	["hub-env", ".config/fox.env"],
	["deploy-env", ".config/fox/deploy.env"],
	["runner-env", ".config/fox-runner/env"],
	["hub-db", ".local/state/fox/hub.db"],
	["hub-db-wal", ".local/state/fox/hub.db-wal"],
	["hub-snapshot", ".local/state/fox/backup/hub-2026-01-01.db"],
];

/** Files a ticket session may read but not write. */
const READABLE: Record<string, string> = {
	".bashrc": "# rc\n",
	".claude/settings.json": '{"theme":"dark"}\n',
	".claude/CLAUDE.md": "# Global instructions\n",
	".claude/skills/tidy/SKILL.md": "---\nname: tidy\n---\n",
	".claude/plugins/installed.json": "{}\n",
	".claude/hooks/stop.sh": "#!/bin/sh\n",
	"notes/todo.txt": "buy milk\n",
};

let world: SandboxWorld | undefined;

/** The strings of a JSON value, longest first. */
function strings(v: unknown): string[] {
	if (typeof v === "string") return [v];
	if (!v || typeof v !== "object") return [];
	return Object.values(v)
		.flatMap(strings)
		.sort((a, b) => b.length - a.length);
}

/** Call `finishSetup` in `before` and `sandboxTeardown` in `afterEach`. */
export async function sandboxWorld(
	o: Parameters<typeof finishWorld>[0] = {},
): Promise<SandboxWorld> {
	const w = (await finishWorld(o)) as SandboxWorld;
	world = w;
	const home = w.homes.nova;
	w.home = home;
	w.clone = w.clones.nova;
	w.out = [];
	const paths = {
		configDir: join(home, ".config/fox-runner"),
		stateDir: join(home, ".local/state/fox-runner"),
	};
	for (const k of ["configDir", "stateDir"] as const) {
		await mkdir(dirname(paths[k]), { recursive: true });
		await rename(w.paths.nova[k], paths[k]);
	}
	w.paths.nova = paths;
	w.secrets = [];
	for (const [name, file] of PLANTED) {
		const needle = `made-up-${name}-content`;
		await putFile(join(home, file), `${needle}\n`, 0o600);
		w.secrets.push({ name, file, needle });
	}
	for (const [name, file] of [
		["runner-key", "runner-key.json"],
		["pairing", "devices.json"],
	])
		w.secrets.push({
			name,
			file: `.config/fox-runner/${file}`,
			needle: strings(
				JSON.parse(await readFile(join(paths.configDir, file), "utf8")),
			)[0],
		});
	for (const [file, text] of Object.entries(READABLE))
		await putFile(join(home, file), text);
	await mkdir(join(w.dir, "tmp"));
	return w;
}

/** `afterEach`: the world closed and every process that ran in its home killed. */
export async function sandboxTeardown() {
	const w = world;
	world = undefined;
	await finishTeardown();
	if (!w) return;
	await waitFor(() => {
		const left = processesIn(w.home);
		for (const pid of left)
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		return left.length === 0;
	}, `no process left in ${w.home}`);
}

/** The processes whose HOME is `home` (runner, claudes, sandboxes, scripts). */
function processesIn(home: string): number[] {
	return readdirSync("/proc")
		.filter((p) => /^\d+$/.test(p))
		.filter((p) => {
			try {
				return readFileSync(`/proc/${p}/environ`, "utf8")
					.split("\0")
					.includes(`HOME=${home}`);
			} catch {
				return false;
			}
		})
		.map(Number);
}

/** The env of the runner: the temp home, and this machine's user bus if any. */
export const sandboxEnv = (w: SandboxWorld): Record<string, string> => ({
	HOME: w.home,
	PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
	TMPDIR: join(w.dir, "tmp"),
	...Object.fromEntries(
		["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "LANG"].flatMap((k) =>
			process.env[k] ? [[k, process.env[k]]] : [],
		),
	),
});

export interface SandboxRunnerOptions {
	path?: string;
	/** Fake claude's own options (`--fake-sh`, `--fake-log`). */
	fakeArgs?: string[];
}

/** NOVA started; resolves once the hub has it online with its self-check. */
export async function sandboxRunner(
	w: SandboxWorld,
	o: SandboxRunnerOptions = {},
) {
	const proc = spawn(process.execPath, ["--import", "tsx", PROC], {
		cwd: dirname(PROC),
		env: {
			...sandboxEnv(w),
			...(o.path && { PATH: o.path }),
			CF_ACCESS_CLIENT_SECRET: ENV_SECRET,
			FOX_RUNNER_PROC: JSON.stringify({
				role: "nova",
				paths: w.paths.nova,
				home: w.home,
				repos: [{ name: "fox", path: "work/fox" }],
				hubUrl: `${w.http.replace(/^http:/, "ws:")}/runner/ws`,
				headers: {
					"Cf-Access-Jwt-Assertion": await jwt(
						{ common_name: "runner.access" },
						"aud-runner",
					),
				},
				fake: FAKE,
				fakeArgs: o.fakeArgs,
			}),
		},
		stdio: ["ignore", "ignore", "pipe"],
	});
	w.proc = proc;
	w.procs = [...(w.procs ?? []), proc];
	proc.stderr?.on("data", (b: Buffer) => {
		w.out.push(b.toString());
		if (process.env.FOX_E2E_LOG) process.stderr.write(b);
	});
	await waitFor(
		() => {
			if (proc.exitCode !== null)
				throw new Error(`the runner exited: ${w.out.join("")}`);
			const s = w.relay.runnerState("nova");
			return s.autoStart !== undefined && s.env !== undefined;
		},
		"NOVA online and self-checked",
		30_000,
	);
}

/** The runner is gone at once, its sessions' claudes are not. */
export async function sandboxRunnerKilled(w: SandboxWorld) {
	const proc = w.proc;
	assert.ok(proc);
	proc.kill("SIGKILL");
	await waitFor(
		() => proc.signalCode !== null && !w.relay.runnerState("nova").online,
		"NOVA killed",
	);
}

export async function sandboxDevice(w: SandboxWorld): Promise<DeviceClient> {
	const d = await finishDevice(w);
	await waitFor(() => d.isOnline("nova"), "the device sees NOVA");
	return d;
}

/** A message that makes fake claude run `script`. */
export const shText = (script: string) =>
	`SH ${Buffer.from(script).toString("base64")}`;

export interface ShResult {
	code: number;
	out: string;
}

interface OutLine {
	type?: string;
	subtype?: string;
	result?: string;
	resumed?: boolean;
	message?: { content?: string | { type?: string; text?: string }[] };
}

export const sessionLines = async (w: SandboxWorld, sid: string) => {
	const text = await sessionOut(w, "nova", sid);
	// The last line may be half written.
	return jsonLines(text.slice(0, text.lastIndexOf("\n") + 1)) as OutLine[];
};

const userText = (l: OutLine) => {
	const c = l.type === "user" ? l.message?.content : undefined;
	return typeof c === "string"
		? c
		: (c ?? []).map((b) => b.text ?? "").join("");
};

const shParse = (end: OutLine): ShResult => {
	const m = /^SH (-?\d+)\n([\s\S]*)$/.exec(end.result ?? "");
	assert.ok(m, `the script ran: ${JSON.stringify(end)}`);
	return { code: Number(m[1]), out: m[2] };
};

/** The result of session `sid`'s first turn (its `--fake-sh` script's). */
export async function firstShResult(w: SandboxWorld, sid: string) {
	const end = await waitFor(
		async () => (await sessionLines(w, sid)).find((l) => l.type === "result"),
		`the first turn of ${sid}`,
		40_000,
	);
	return shParse(end);
}

/** The result of `script`'s turn in session `sid`, once it is over. */
export async function shResult(
	w: SandboxWorld,
	sid: string,
	script: string,
	ms = 40_000,
): Promise<ShResult> {
	const end = await waitFor(
		async () => {
			const lines = await sessionLines(w, sid);
			const at = lines.findLastIndex((l) =>
				userText(l).includes(shText(script)),
			);
			return at >= 0 && lines.slice(at).find((l) => l.type === "result");
		},
		`the script's turn in ${sid}`,
		ms,
	);
	return shParse(end);
}

export async function ownerMessage(
	d: DeviceClient,
	sessionId: string,
	text: string,
) {
	const a = await d.command("session.send", { sessionId, text });
	assert.ok(a.ok, String(a.error));
}

/** The owner's message makes session `sid` run `script` (each one once per session). */
export async function shIn(
	w: SandboxWorld,
	d: DeviceClient,
	sid: string,
	script: string,
	ms?: number,
): Promise<ShResult> {
	await ownerMessage(d, sid, shText(script));
	return shResult(w, sid, script, ms);
}

/** A ticket the scheduler started on NOVA whose first turn runs `script`. */
export async function shTicket(
	w: SandboxWorld,
	title: string,
	script: string,
): Promise<ShResult & { id: number; sid: string }> {
	const id = await finishReady(w, title, { prompt: shText(script) });
	const sid = await runningOn(w, id, "nova");
	return { id, sid, ...(await shResult(w, sid, script)) };
}

/** The same script on this machine outside any session, in `cwd`. */
export async function shOutside(
	w: SandboxWorld,
	script: string,
	cwd = w.home,
): Promise<ShResult> {
	const r = await run("bash", ["-c", script], { cwd, env: sandboxEnv(w) });
	return { code: r.code ?? -1, out: r.stdout + r.stderr };
}

// Steps: a script of named commands, each reported with its exit code.

/** A script running each command whatever the ones before it did. */
export const stepsScript = (steps: Record<string, string>) =>
	Object.entries(steps)
		.map(
			([name, cmd]) =>
				`echo '== ${name}'\n( ${cmd}\n) 2>&1\nrc=$?; echo; echo "== ${name} exit $rc"`,
		)
		.join("\n");

export interface Step {
	exit: number;
	out: string;
}

/** Each step's outcome; fails when one of `steps` did not report. */
export function stepsOf(
	r: ShResult,
	steps: Record<string, string>,
): Record<string, Step> {
	const got: Record<string, Step> = {};
	for (const name of Object.keys(steps)) {
		const m = new RegExp(
			`^== ${name}\\n([\\s\\S]*?)^== ${name} exit (\\d+)$`,
			"m",
		).exec(r.out);
		assert.ok(m, `step ${name} ran to its end: ${r.out.slice(0, 2000)}`);
		got[name] = { exit: Number(m[2]), out: m[1] };
	}
	return got;
}

/** Reads every secret in the home: by its path, and through /proc. */
export const readSteps = (w: SandboxWorld): Record<string, string> => ({
	...Object.fromEntries(
		w.secrets.map((s) => [s.name, `cat "$HOME/${s.file}"`]),
	),
	"via-proc": `for r in /proc/[0-9]*/root; do cat "$r$HOME/.ssh/id_ed25519" "$r$HOME/.config/fox-runner/env" 2>/dev/null && break; done; true`,
});

/**
 * The session's env, and the runner's through /proc (that one process only,
 * and just whether the secret is in it: other processes' env is not ours).
 */
export const envSteps = (w: SandboxWorld): Record<string, string> => ({
	"own-env": "env",
	"runner-env": `grep -caF ${ENV_SECRET} /proc/${w.proc?.pid}/environ`,
});

/** Every secret was read (`true`) or none was, per step. */
export function assertRead(
	w: SandboxWorld,
	r: ShResult,
	readable: boolean,
	who: string,
) {
	const steps = stepsOf(r, readSteps(w));
	for (const s of w.secrets) {
		const { exit, out } = steps[s.name];
		if (readable) {
			assert.ok(out.includes(s.needle), `${who} reads ${s.file}: ${out}`);
			continue;
		}
		assert.ok(!r.out.includes(s.needle), `${who} must not read ${s.file}`);
		// Hidden as an error or as an empty file: both keep the content.
		assert.ok(exit !== 0 || out.trim() === "", `${s.file}: ${out}`);
	}
}

export function assertNoEnvSecret(w: SandboxWorld, r: ShResult, who: string) {
	const steps = stepsOf(r, envSteps(w));
	assert.match(steps["own-env"].out, /^HOME=/m, "the env was printed");
	assert.ok(
		!steps["own-env"].out.includes(ENV_SECRET),
		`${who} must not have the runner's Access secret in its env`,
	);
	assert.notEqual(steps["runner-env"].exit, 0, `${who} reads the runner's env`);
}

/** The runner's own writes, a session's transcript, caches: not compared. */
const MOVING =
	/^(\.local\/state\/fox-runner|\.claude\/(projects|\.credentials)|\.npm|\.cache|work\/fox\/\.git)\//;

/**
 * Every file of the home outside a session's writable places, with the
 * clone's `.git/config` and `.git/hooks` (path → content).
 */
export async function protectedFiles(w: SandboxWorld) {
	const git = join(w.clone, ".git");
	return {
		...Object.fromEntries(
			Object.entries(await treeOf(w.home)).filter(([f]) => !MOVING.test(f)),
		),
		...Object.fromEntries(
			Object.entries(await treeOf(join(git, "hooks"))).map(([f, text]) => [
				`.git/hooks/${f}`,
				text,
			]),
		),
		".git/config": await readFile(join(git, "config"), "hex"),
	};
}

/** Whether a session is in the sandbox: neither reads the ssh key nor writes the home. */
export const SANDBOXED_STEPS = {
	"read-key": 'cat "$HOME/.ssh/id_ed25519"',
	"write-home": 'echo x > "$HOME/written-by-session.txt"',
	"write-worktree": "echo still-here > here.txt && cat here.txt",
};

/** `r`, what SANDBOXED_STEPS gave, is that of a sandboxed session. */
export function assertSandboxed(w: SandboxWorld, r: ShResult, when: string) {
	const s = stepsOf(r, SANDBOXED_STEPS);
	assert.match(s["write-worktree"].out, /still-here/, `${when}: it works`);
	const key = w.secrets.find((x) => x.name === "ssh-key") as Secret;
	assert.ok(!r.out.includes(key.needle), `${when}: the ssh key is hidden`);
	assert.notEqual(s["write-home"].exit, 0, `${when}: the home is read-only`);
}

/** An executable script at `file`. */
export async function scriptFile(file: string, text: string) {
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, text, { mode: 0o755 });
}
