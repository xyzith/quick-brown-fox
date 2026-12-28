/**
 * FOX-281: a first install. A fresh checkout and an empty home where only the
 * two env files are filled in; the hub and the runner start with the commands
 * of their systemd units, and the owner approves the runner in Chromium.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { parseEnv } from "node:util";
import { closeBrowser, openAdmin } from "./fixtures/browser.ts";
import {
	type AccessStandIn,
	accessStandIn,
	listeningPort,
	singleCommitCheckout,
} from "./fixtures/public.ts";
import { fakeClaudeBin } from "./fixtures/rename.ts";
import { run, waitFor } from "./fixtures/util.ts";

let tmp: string;
let access: AccessStandIn;
const stops: (() => Promise<void>)[] = [];
before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "public-fresh-"));
	access = await accessStandIn();
});
after(async () => {
	for (const stop of stops.reverse()) await stop();
	await closeBrowser();
	access.close();
	await rm(tmp, { recursive: true, force: true });
});

/** `text` with the value of each of `values`, which it must have a line for. */
function fillIn(text: string, values: Record<string, string>): string {
	let out = text;
	for (const [k, v] of Object.entries(values)) {
		const line = new RegExp(`^${k}=.*$`, "m");
		assert.match(out, line, `the example has ${k}`);
		out = out.replace(line, `${k}=${v}`);
	}
	return out;
}

/** Runs a unit's command as systemd would, in a process group of its own; what it printed. */
function unit(
	cmd: string,
	args: string[],
	cwd: string,
	env: Record<string, string>,
) {
	const child = spawn(cmd, args, {
		cwd,
		env,
		detached: true,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let out = "";
	for (const s of [child.stdout, child.stderr])
		s.on("data", (b: Buffer) => {
			out += b.toString();
		});
	let ended = false;
	const over = () => {
		ended = true;
	};
	child.once("close", over);
	child.once("error", (e) => {
		out += e.message;
		over();
	});
	const signal = (s: NodeJS.Signals) => {
		try {
			if (child.pid) process.kill(-child.pid, s);
		} catch {}
	};
	stops.push(async () => {
		signal("SIGTERM");
		await waitFor(() => ended, `${cmd} stopped`, 10_000).catch(() =>
			signal("SIGKILL"),
		);
	});
	return { out: () => out, ended: () => ended };
}

test("on an empty home with only the two env files filled in, the hub and the runner start, the owner approves the runner on /admin and it shows online [FOX-281 AC5]", async () => {
	const checkout = singleCommitCheckout(join(tmp, "checkout"));
	const home = join(tmp, "home");
	await mkdir(home);
	const base = {
		HOME: home,
		PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
	};
	const build = await run("npm", ["run", "build:web", "-w", "hub"], {
		cwd: checkout,
		env: base,
	});
	assert.equal(build.code, 0, build.stdout + build.stderr);

	// The hub, from hub/.env.example.
	const hubEnv = join(home, ".config/fox.env");
	await mkdir(dirname(hubEnv), { recursive: true });
	await writeFile(
		hubEnv,
		fillIn(await readFile(join(checkout, "hub/.env.example"), "utf8"), {
			...access.hubEnv,
			PORT: "0",
		}),
		{ mode: 0o600 },
	);
	const hub = unit("npm", ["start"], join(checkout, "hub"), {
		...base,
		NODE_ENV: "production",
		...(parseEnv(await readFile(hubEnv, "utf8")) as Record<string, string>),
	});
	access.hubPort = await waitFor(
		() => {
			assert.ok(!hub.ended(), `the hub ended:\n${hub.out()}`);
			return listeningPort(hub.out());
		},
		"the hub listens",
		60_000,
	);

	// The runner, from its env file alone.
	const runnerEnv = join(home, ".config/fox-runner/env");
	await mkdir(dirname(runnerEnv), { recursive: true });
	await writeFile(
		runnerEnv,
		[...access.runnerEnv, "RUNNER_NAME=First runner", ""].join("\n"),
		{ mode: 0o600 },
	);
	await fakeClaudeBin(join(home, ".local/bin/claude"));
	const runner = unit(
		join(checkout, "runner/bin/fox-runner"),
		["serve"],
		join(checkout, "runner"),
		{ ...base, PATH: `${home}/.local/bin:${base.PATH}` },
	);
	const code = await waitFor(
		() => {
			assert.ok(!runner.ended(), `the runner ended:\n${runner.out()}`);
			return /waiting for approval in \/admin, pairing code (.+)$/m
				.exec(runner.out())?.[1]
				.trim();
		},
		"the runner waits for approval",
		60_000,
	);

	const { page, errors, context } = await openAdmin(
		access.url,
		async () => ({}),
	);
	try {
		const row = page.locator("li.runner.pending").filter({ hasText: code });
		await row.waitFor();
		assert.equal(await row.getByLabel("Name").inputValue(), "First runner");
		await row.getByRole("button", { name: "Approve" }).click();
		await page
			.locator("article.runner-card")
			.filter({ hasText: "First runner" })
			.locator("span.runner-online", { hasText: /^online$/ })
			.waitFor();
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});
