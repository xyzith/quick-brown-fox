/** FOX-426: installing and building on a machine without Rust that cannot use ssh. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { parseEnv } from "node:util";
import type { Locator } from "playwright";
import { closeBrowser, openAdmin } from "./fixtures/browser.ts";
import { herLogo } from "./fixtures/mascot.ts";
import {
	type AccessStandIn,
	accessStandIn,
	copyRepoFiles,
	hubPortOf,
	startUnit,
} from "./fixtures/public.ts";
import { run, waitFor } from "./fixtures/util.ts";

/** Not on this machine, or of no use: each fails as a missing command does. */
const MISSING = ["cargo", "rustc", "rustup", "ssh"];

let tmp: string;
let access: AccessStandIn;
let stopHub = async () => {};
before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "piying-install-"));
	access = await accessStandIn();
});
after(async () => {
	await stopHub();
	await closeBrowser();
	access.close();
	await rm(tmp, { recursive: true, force: true });
});

/** The environment of such a machine, its home and npm cache empty. */
async function bareMachine(): Promise<Record<string, string>> {
	const home = join(tmp, "home");
	const bin = join(tmp, "bin");
	await mkdir(home);
	await mkdir(bin);
	for (const name of MISSING)
		await writeFile(join(bin, name), "#!/bin/sh\nexit 127\n", { mode: 0o755 });
	const proxies = Object.entries(process.env).filter(([k]) =>
		/^(https?|no|all)_proxy$|^NODE_EXTRA_CA_CERTS$/i.test(k),
	);
	return {
		...(Object.fromEntries(proxies) as Record<string, string>),
		HOME: home,
		PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
		npm_config_cache: join(tmp, "npm-cache"),
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
		GIT_SSH_COMMAND: join(bin, "ssh"),
	};
}

/** How much of the picture on `canvas` is opaque, from 0 to 1. */
const opaqueShare = (canvas: Locator) =>
	canvas.evaluate((el) => {
		const { width, height } = el as HTMLCanvasElement;
		const c = new OffscreenCanvas(width, height).getContext("2d");
		if (!c) throw new Error("no 2D context");
		c.drawImage(el as HTMLCanvasElement, 0, 0);
		const { data } = c.getImageData(0, 0, width, height);
		return (
			data.filter((v, i) => i % 4 === 3 && v === 255).length / (width * height)
		);
	});

test("without Rust and without ssh, npm ci and the build succeed, and the page shows the mascot with no error in the console [FOX-426 AC4]", async () => {
	const env = await bareMachine();
	const checkout = join(tmp, "checkout");
	copyRepoFiles(checkout);
	for (const name of MISSING)
		assert.equal(
			spawnSync(name, ["--version"], { env, stdio: "ignore" }).status,
			127,
			`${name} cannot be used`,
		);

	for (const args of [["ci"], ["run", "build"]]) {
		const done = await run("npm", args, { cwd: checkout, env });
		assert.equal(
			done.code,
			0,
			`npm ${args.join(" ")}:\n${done.stdout}${done.stderr}`,
		);
	}

	const example = await readFile(join(checkout, "hub/.env.example"), "utf8");
	const hub = startUnit("npm", ["start"], join(checkout, "hub"), {
		...env,
		NODE_ENV: "production",
		...(parseEnv(example) as Record<string, string>),
		...access.hubEnv,
		PORT: "0",
	});
	stopHub = hub.stop;
	access.hubPort = await hubPortOf(hub);
	const { page, errors, context } = await openAdmin(
		access.url,
		async () => ({}),
	);
	try {
		await page.setViewportSize({ width: 1440, height: 900 });
		await herLogo(page).waitFor();
		const canvas = page.locator("fox-mascot canvas");
		if (!(await canvas.isVisible())) await herLogo(page).click();
		await canvas.waitFor();
		await waitFor(
			async () => (await opaqueShare(canvas)) > 0.02,
			"the mascot is drawn",
		);
		assert.deepEqual(errors, []);
	} finally {
		await context.close();
	}
});
