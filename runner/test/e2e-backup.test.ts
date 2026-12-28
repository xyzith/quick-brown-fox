/**
 * FOX-42 end to end: hub.db snapshots on the hub host and the copy back to NOVA.
 * AC1/AC2 run the command the systemd unit deploy/fox-backup.service
 * starts (its ExecStart, with this checkout as the working directory) against
 * a temp hub.db that a live TicketStore keeps writing to. AC3 runs
 * deploy/fetch-backup.sh, the last step of deploy/deploy.sh, with `ssh` and
 * `scp` stubs on PATH that act on a temp hub-host home, so neither the real
 * hub host nor the real ~/backup is touched.
 */

import assert from "node:assert/strict";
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
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { TicketStore } from "../../hub/src/tickets.ts";
import { localDate, run, snapshots } from "./fixtures/util.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const REPO = "/tmp/fox-backup-repo";
const SPEC = {
	title: "T",
	repo: REPO,
	story: "S",
	acceptance: ["x"],
	weight: "light",
};

/** The service's ExecStart, as [program args…] after the node binary. */
async function unitCommand(): Promise<string[]> {
	const unit = await readFile(join(ROOT, "deploy/fox-backup.service"), "utf8");
	const m = /^ExecStart=(\S+)\s+(.*)$/m.exec(unit);
	assert.ok(m, "the unit has an ExecStart");
	assert.match(m[1], /\/node$/, "ExecStart runs node");
	assert.match(unit, /^WorkingDirectory=@REPO@\/hub$/m);
	assert.match(unit, /^Type=oneshot$/m);
	return m[2].trim().split(/\s+/);
}

/**
 * What the timer starts: the unit's ExecStart in its WorkingDirectory, for a
 * user whose HOME is `home` (FOX_DB unset: its default under HOME).
 */
async function runUnit(home: string) {
	const { FOX_DB: _, ...env } = process.env;
	return run(process.execPath, await unitCommand(), {
		cwd: join(ROOT, "hub"),
		env: { ...env, HOME: home },
	});
}

describe("hub.db backup (#42)", () => {
	let tmp: string;
	/** A hub's state dir under tmp/<name>, with a live TicketStore on its hub.db. */
	function hub(name: string) {
		const home = join(tmp, name);
		const state = join(home, ".local/state/fox");
		const db = join(state, "hub.db");
		const store = new TicketStore(db, undefined, [{ name: REPO, path: REPO }]);
		return { home, state, db, store };
	}
	before(async () => {
		tmp = await mkdtemp(join(tmpdir(), "fox-backup-"));
	});
	after(async () => {
		await rm(tmp, { recursive: true, force: true });
	});

	test("the daily timer starts the backup service once a day [FOX-42 AC1]", async () => {
		const timer = await readFile(join(ROOT, "deploy/fox-backup.timer"), "utf8");
		assert.match(timer, /^OnCalendar=daily$/m);
		assert.match(timer, /^Persistent=true$/m);
		assert.match(timer, /^WantedBy=timers\.target$/m);
		await unitCommand();
		const deploy = await readFile(join(ROOT, "deploy/deploy.sh"), "utf8");
		assert.match(deploy, /fox-backup\.timer/, "deploy installs the timer");
		assert.match(deploy, /enable (-q )?--now fox-backup\.timer/);
	});

	test("the service's command writes a complete, openable snapshot of a hub.db that is being written to, and the hub keeps writing [FOX-42 AC1]", async () => {
		const { home, state, db, store } = hub("ac1");
		const ids: number[] = [];
		for (let i = 0; i < 40; i++) ids.push(store.create(SPEC, "user").id);
		// Rows sit in the WAL, not hub.db itself: a plain cp would lose them.
		const wal = await readFile(`${db}-wal`);
		assert.ok(wal.length > 0, "un-checkpointed writes in the WAL");

		let writes = 0;
		let failed: unknown;
		const writer = setInterval(() => {
			try {
				store.setPriority(
					ids[writes % ids.length],
					["low", "medium", "high"][writes % 3],
					"user",
				);
				writes++;
			} catch (e) {
				failed = e;
			}
		}, 2);
		const r = await runUnit(home);
		clearInterval(writer);
		assert.equal(r.code, 0, r.stderr);
		assert.equal(failed, undefined, "no hub write failed during the backup");
		assert.ok(writes > 0, "the hub wrote while the backup ran");
		// The hub still works after it.
		ids.push(store.create(SPEC, "user").id);

		const dir = join(state, "backup");
		assert.deepEqual(await snapshots(dir), [`hub-${localDate()}.db`]);
		const snap = new DatabaseSync(join(dir, `hub-${localDate()}.db`), {
			readOnly: true,
		});
		const ok = snap.prepare("PRAGMA integrity_check").get();
		assert.equal(ok?.integrity_check, "ok");
		const n = snap.prepare("SELECT count(*) AS n FROM tickets").get();
		snap.close();
		assert.equal(n?.n, 40, "every ticket made before the snapshot");
		assert.equal(store.list().length, 41);
		store.close();
	});

	test("with 7 snapshots in the backup directory, a new one leaves only the newest 7 [FOX-42 AC2]", async () => {
		const { home, state, store } = hub("ac2");
		store.create(SPEC, "user");
		const dir = join(state, "backup");
		await mkdir(dir, { recursive: true });
		const old = [1, 2, 3, 4, 5, 6, 7].map((d) => `hub-2020-01-0${d}.db`);
		for (const f of old) await writeFile(join(dir, f), "old");
		await writeFile(join(dir, "notes.txt"), "not a snapshot");

		const r = await runUnit(home);
		store.close();
		assert.equal(r.code, 0, r.stderr);
		assert.deepEqual(await snapshots(dir), [
			...old.slice(1),
			`hub-${localDate()}.db`,
		]);
		assert.ok(
			(await readdir(dir)).includes("notes.txt"),
			"other files are left alone",
		);
	});

	describe("deploy brings the newest snapshot back to NOVA", () => {
		let hubHome: string;
		let novaHome: string;
		let bin: string;
		const remoteDir = () => join(hubHome, ".local/state/fox/backup");
		const localDir = () => join(novaHome, "backup/fox-hub");

		before(async () => {
			bin = join(tmp, "bin");
			await mkdir(bin, { recursive: true });
			// ssh [-o X]… host cmd → the command in the fake hub-host home.
			await writeFile(
				join(bin, "ssh"),
				`#!/usr/bin/env bash
while [[ "$1" == -* ]]; do shift 2; done
shift
cd "$FAKE_HUB_HOME" && exec bash -c "$*"
`,
				{ mode: 0o755 },
			);
			// scp [-o X]… [-q] host:path local → cp from the fake hub-host home.
			await writeFile(
				join(bin, "scp"),
				`#!/usr/bin/env bash
[[ -n "$FAKE_SCP_FAIL" ]] && { echo "scp: connection lost" >&2; exit 1; }
args=()
while (( $# )); do
  case "$1" in -o) shift 2 ;; -*) shift ;; *) args+=("$1"); shift ;; esac
done
src=\${args[0]#*:}
[[ "$src" == /* ]] || src="$FAKE_HUB_HOME/$src"
exec cp "$src" "\${args[1]}"
`,
				{ mode: 0o755 },
			);
		});

		async function fresh() {
			hubHome = await mkdtemp(join(tmp, "hubhost-"));
			novaHome = await mkdtemp(join(tmp, "nova-"));
		}
		function fetchBackup(extra: NodeJS.ProcessEnv = {}) {
			return run("bash", [join(ROOT, "deploy/fetch-backup.sh")], {
				cwd: ROOT,
				env: {
					...process.env,
					PATH: `${bin}:${process.env.PATH}`,
					HOME: novaHome,
					DEPLOY_HOST: "hub-host",
					FAKE_HUB_HOME: hubHome,
					...extra,
				},
			});
		}

		test("deploy.sh ends with the copy back (to a host that is not this machine, FOX-68), and its failure cannot fail the deploy [FOX-42 AC3]", async () => {
			const deploy = await readFile(join(ROOT, "deploy/deploy.sh"), "utf8");
			const trap =
				/^if \(\( ! local_host \)\); then\n\s+trap 'deploy\/fetch-backup\.sh .*\|\| .*' EXIT\nfi$/m.exec(
					deploy,
				);
			assert.ok(trap, "an EXIT trap runs fetch-backup.sh with a fallback");
			for (const f of [
				"deploy/deploy-env.sh",
				"deploy/deploy.sh",
				"deploy/fetch-backup.sh",
			]) {
				const r = await run("bash", ["-n", join(ROOT, f)], { cwd: ROOT });
				assert.equal(r.code, 0, `${f} parses: ${r.stderr}`);
			}
			assert.ok(
				deploy.indexOf(trap[0]) < deploy.indexOf('on_host "$REPO" "$ENV_FILE"'),
				"set before anything on the hub host can fail",
			);
			// Code reaches the host only through its own fox-sync fetch.
			assert.doesNotMatch(deploy, /git push/);
			assert.match(deploy, /git fetch -q --prune fox-sync/);
		});

		test("after a deploy NOVA's ~/backup/fox-hub holds the hub's newest snapshot, and keeps only 7 [FOX-42 AC3]", async () => {
			await fresh();
			await mkdir(remoteDir(), { recursive: true });
			const today = `hub-${localDate()}.db`;
			await writeFile(join(remoteDir(), "hub-2026-11-01.db"), "older");
			await writeFile(join(remoteDir(), today), "newest");
			await mkdir(localDir(), { recursive: true });
			const kept = [1, 2, 3, 4, 5, 6, 7].map((d) => `hub-2026-10-0${d}.db`);
			for (const f of kept) await writeFile(join(localDir(), f), "x");

			const r = await fetchBackup();
			assert.equal(r.code, 0, r.stderr);
			assert.equal(await readFile(join(localDir(), today), "utf8"), "newest");
			assert.deepEqual(await snapshots(localDir()), [...kept.slice(1), today]);
			assert.doesNotMatch(r.stderr, /warning/i);
		});

		test("the hub's newest snapshot is days old: it is copied, with a warning that the timer stopped [FOX-42 AC3]", async () => {
			await fresh();
			await mkdir(remoteDir(), { recursive: true });
			await writeFile(join(remoteDir(), "hub-2020-01-01.db"), "stale");
			const r = await fetchBackup();
			assert.equal(r.code, 0);
			assert.match(r.stderr, /warning: .*2020-01-01/);
			assert.equal(
				await readFile(join(localDir(), "hub-2020-01-01.db"), "utf8"),
				"stale",
			);
		});

		test("NOVA already holds 7 later-dated copies: the one just copied is kept all the same [FOX-42 AC3]", async () => {
			await fresh();
			await mkdir(remoteDir(), { recursive: true });
			await writeFile(join(remoteDir(), "hub-2020-01-01.db"), "restored");
			await mkdir(localDir(), { recursive: true });
			const later = [1, 2, 3, 4, 5, 6, 7].map((d) => `hub-2026-10-0${d}.db`);
			for (const f of later) await writeFile(join(localDir(), f), "x");
			const r = await fetchBackup();
			assert.equal(r.code, 0);
			assert.deepEqual(await snapshots(localDir()), [
				"hub-2020-01-01.db",
				...later,
			]);
		});

		test("no snapshot on the hub host yet: the step exits 0 and only prints a warning [FOX-42 AC3]", async () => {
			await fresh();
			const r = await fetchBackup();
			assert.equal(r.code, 0);
			assert.match(r.stderr, /warning/i);
			assert.deepEqual(await readdir(novaHome), [], "nothing created");
		});

		test("the copy fails: the step exits 0, prints a warning and leaves no partial file [FOX-42 AC3]", async () => {
			await fresh();
			await mkdir(remoteDir(), { recursive: true });
			await writeFile(join(remoteDir(), "hub-2026-11-02.db"), "newest");
			const r = await fetchBackup({ FAKE_SCP_FAIL: "1" });
			assert.equal(r.code, 0);
			assert.match(r.stderr, /warning/i);
			const files = await readdir(localDir()).catch(() => []);
			assert.deepEqual(files, []);
		});

		test("hub host unreachable: the step exits 0 and only prints a warning [FOX-42 AC3]", async () => {
			await fresh();
			const r = await fetchBackup({ FAKE_HUB_HOME: join(tmp, "missing") });
			assert.equal(r.code, 0);
			assert.match(r.stderr, /warning/i);
		});
	});
});
