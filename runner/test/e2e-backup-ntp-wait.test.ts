/**
 * FOX-414: the daily backup's wait for NTP on a host with systemd 255, whose
 * `timedatectl show` has no -P. The ExecStartPre and ExecStart lines of
 * deploy/fox-backup.service run in order, as systemd runs them, in a temp HOME
 * with a fake `timedatectl` first on PATH.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	localDate,
	putFile,
	snapshots,
	waitFor,
	wholeLines,
} from "./fixtures/util.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
/** Less than the unit's 10 s between two polls: a run that had to wait for one is too late. */
const DEADLINE_MS = 8_000;

/**
 * `timedatectl show -p NTPSynchronized [--value]` of systemd 255, which has no
 * -P; anything else fails. Notes each call in `calls`; the clock is synced once
 * the file `synced` exists.
 */
const TIMEDATECTL = `#!${process.execPath}
const { appendFileSync, existsSync } = require("node:fs");
const { join } = require("node:path");
const { parseArgs } = require("node:util");
const args = process.argv.slice(2);
appendFileSync(join(__dirname, "calls"), args.join(" ") + "\\n");
try {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: {
			property: { type: "string", short: "p" },
			value: { type: "boolean" },
		},
	});
	if (positionals.join() !== "show" || values.property !== "NTPSynchronized")
		throw new Error("the fake only shows NTPSynchronized");
	const synced = existsSync(join(__dirname, "synced")) ? "yes" : "no";
	console.log(values.value ? synced : "NTPSynchronized=" + synced);
} catch (e) {
	console.error("timedatectl: " + e.message);
	process.exit(1);
}
`;

/**
 * The unit's ExecStartPre lines, then its ExecStart, for sh to run: it splits
 * and quotes them as systemd does; what only systemd expands or unescapes is
 * refused.
 */
async function unitSteps() {
	const unit = await readFile(join(ROOT, "deploy/fox-backup.service"), "utf8");
	return ["ExecStartPre", "ExecStart"].flatMap((key) =>
		[...unit.matchAll(new RegExp(`^${key}=(.*)$`, "gm"))].map(([, line]) => {
			assert.doesNotMatch(line, /[%\\]|\$[\w{$]/, "sh reads this differently");
			return {
				key,
				command: line.replace("@NODE_BIN@/node", `'${process.execPath}'`),
			};
		}),
	);
}

/** A host with a hub.db of one row and the fake timedatectl. */
async function host(t: TestContext) {
	const home = await mkdtemp(join(tmpdir(), "fox-ntp-wait-"));
	const bin = join(home, "bin");
	const state = join(home, ".local/state/fox");
	await mkdir(state, { recursive: true });
	const db = new DatabaseSync(join(state, "hub.db"));
	db.exec("CREATE TABLE notes (text); INSERT INTO notes VALUES ('kept')");
	db.close();
	await putFile(join(bin, "timedatectl"), TIMEDATECTL, 0o755);
	const steps = await unitSteps();

	let stop = async () => {};
	t.after(async () => {
		await stop();
		await rm(home, { recursive: true, force: true });
	});

	/** Starts the service: each step only once the one before it succeeded. */
	function start() {
		const { FOX_DB: _, ...env } = process.env;
		const service = { state: "not started", stderr: "", ended: false };
		let pid: number | undefined;
		const done = (async () => {
			for (const { key, command } of steps) {
				service.state = `${key} is still running`;
				// exec and detached: the command leads its own process group, so that
				// stop() gets all of it (`timeout` would leave a group it does not lead).
				const p = spawn("/bin/sh", ["-c", `exec ${command}`], {
					cwd: join(ROOT, "hub"),
					env: { ...env, HOME: home, PATH: `${bin}:${env.PATH}` },
					detached: true,
					stdio: ["ignore", "ignore", "pipe"],
				});
				pid = p.pid;
				p.stderr.on("data", (d) => {
					service.stderr += d;
				});
				const [code] = await once(p, "close");
				pid = undefined;
				service.state = `${key} ended with ${code}`;
				if (code !== 0) break;
			}
			service.ended = true;
		})();
		stop = async () => {
			if (pid) process.kill(-pid, "SIGKILL");
			await done;
		};
		return service;
	}

	const backup = join(state, "backup");
	return {
		bin,
		start,
		calls: async () =>
			wholeLines(await readFile(join(bin, "calls"), "utf8").catch(() => ""))
				.length,
		sync: () => writeFile(join(bin, "synced"), ""),
		/** Everything in the backup directory, half-written files too. */
		written: () => readdir(backup).catch(() => []),
		/** The service succeeds within the deadline, today's snapshot is there and whole. */
		async snapshotted(service: ReturnType<typeof start>) {
			const from = localDate();
			await waitFor(
				() => service.ended,
				() =>
					`no end ${DEADLINE_MS / 1000} s after the clock was synced: ${service.state}; stderr: ${service.stderr.split("\n")[0]}`,
				DEADLINE_MS,
			);
			assert.equal(service.state, "ExecStart ended with 0", service.stderr);
			const files = await snapshots(backup);
			assert.equal(files.length, 1);
			// Either day, when midnight passed meanwhile.
			assert.ok(
				[from, localDate()].some((d) => files[0] === `hub-${d}.db`),
				files[0],
			);
			const snap = new DatabaseSync(join(backup, files[0]), { readOnly: true });
			const ok = snap.prepare("PRAGMA integrity_check").get();
			const row = snap.prepare("SELECT text FROM notes").get();
			snap.close();
			assert.equal(ok?.integrity_check, "ok");
			assert.equal(row?.text, "kept");
		},
	};
}

test("with a timedatectl that has no -P and a synced clock, the backup service writes today's snapshot without waiting [FOX-414 AC1]", async (t) => {
	const h = await host(t);
	await h.sync();
	await h.snapshotted(h.start());
});

test("the backup service writes nothing before the clock is synced, and today's snapshot once it is [FOX-414 AC2]", async (t) => {
	const h = await host(t);
	// The unit's pause between two polls, made short.
	await putFile(
		join(h.bin, "sleep"),
		"#!/bin/sh\nexec /bin/sleep 0.1\n",
		0o755,
	);
	const service = h.start();
	// Asked again: the first "not synced" did not let it through.
	await waitFor(
		async () => (await h.calls()) >= 2,
		() => `the service asks for the clock again: ${service.state}`,
	);
	assert.deepEqual(await h.written(), [], "written before the clock is synced");
	assert.equal(service.state, "ExecStartPre is still running");
	await h.sync();
	await h.snapshotted(service);
});
