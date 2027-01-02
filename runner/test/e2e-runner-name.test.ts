import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	readlink,
	rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { RunnerStore } from "../../hub/src/runners.ts";
import { controlSocket } from "../src/paths.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { OWNER } from "./fixtures/access.ts";
import { startHub } from "./fixtures/hub.ts";
import { accessStandIn } from "./fixtures/public.ts";
import { fakeClaudeBin } from "./fixtures/rename.ts";
import { waitFor } from "./fixtures/util.ts";

const BIN = fileURLToPath(new URL("../bin/fox-runner", import.meta.url));

let tmp: string;
const stops: (() => unknown)[] = [];
before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-name-"));
});
after(async () => {
	for (const stop of stops.reverse()) await stop();
	await rm(tmp, { recursive: true, force: true });
});

async function connectedRunner() {
	const access = await accessStandIn();
	stops.push(() => access.close());
	const paths = {
		configDir: join(tmp, "config"),
		stateDir: join(tmp, "state"),
	};
	for (const dir of Object.values(paths)) await mkdir(dir, { mode: 0o700 });
	const runners = new RunnerStore(join(tmp, "hub.db"));
	stops.push(() => runners.close());
	runners.add(
		(await loadOrCreateRunnerKey(paths.configDir)).pub,
		"NOVA",
		"nova",
	);
	const hub = await startHub({
		config: {
			issuer: access.url,
			aud: { hub: "aud-hub", admin: "aud-admin" },
			owners: [OWNER],
			runner: { aud: "aud-runner" },
		},
		runners,
	});
	stops.push(() => {
		hub.made.close();
		hub.server.close();
	});
	access.hubPort = hub.port;
	await fakeClaudeBin(join(tmp, "bin/claude"));

	const child = spawn(BIN, ["serve"], {
		detached: true,
		env: {
			HOME: tmp,
			PATH: `${join(tmp, "bin")}:${dirname(process.execPath)}:/usr/bin:/bin`,
			FOX_RUNNER_CONFIG: paths.configDir,
			FOX_RUNNER_STATE: paths.stateDir,
			...(parseEnv(access.runnerEnv.join("\n")) as Record<string, string>),
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	let out = "";
	for (const s of [child.stdout, child.stderr])
		s.on("data", (b: Buffer) => {
			out += b.toString();
		});
	let ended = false;
	child.once("close", () => {
		ended = true;
	});
	stops.push(async () => {
		const signal = (s: NodeJS.Signals) => {
			try {
				if (child.pid) process.kill(-child.pid, s);
			} catch {}
		};
		signal("SIGTERM");
		await waitFor(() => ended, "the runner stopped", 10_000).catch(() => {});
		signal("SIGKILL");
	});
	await waitFor(
		() => {
			assert.ok(!ended, `the runner ended:\n${out}`);
			return hub.relay.runnerState("nova").online;
		},
		"the hub has the runner online",
		60_000,
	);
	return paths;
}

async function listenerOf(path: string) {
	const line = (await readFile("/proc/net/unix", "utf8"))
		.split("\n")
		.find((l) => l.endsWith(` ${path}`));
	const socket = `socket:[${line?.trim().split(/\s+/)[6]}]`;
	for (const pid of await readdir("/proc")) {
		if (!/^\d+$/.test(pid)) continue;
		for (const fd of await readdir(`/proc/${pid}/fd`).catch(() => []))
			if ((await readlink(`/proc/${pid}/fd/${fd}`).catch(() => "")) === socket)
				return Number(pid);
	}
	throw new Error(`nobody listens on ${path}`);
}

async function parentOf(pid: number) {
	const stat = await readFile(`/proc/${pid}/stat`, "utf8");
	return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
}

test("a connected `fox-runner serve` and whatever started it are all called fox-runner [FOX-418 AC3]", async () => {
	const paths = await connectedRunner();
	const names: string[] = [];
	for (
		let pid = await listenerOf(controlSocket(paths));
		pid !== process.pid;
		pid = await parentOf(pid)
	) {
		assert.ok(pid > 1, "the runner's processes lead back to this test");
		names.push((await readFile(`/proc/${pid}/comm`, "utf8")).trim());
	}
	assert.deepEqual(
		names,
		names.map(() => "fox-runner"),
		"the main process, then the ones above it",
	);
});
