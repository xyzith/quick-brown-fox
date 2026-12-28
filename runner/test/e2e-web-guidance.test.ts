/**
 * FOX-83: the upstream modern-web-guidance plugin, enabled by the repo's
 * .claude/settings.json, is loaded by NOVA's and the Rho's ticket sessions;
 * runner sessions run with DISABLE_TELEMETRY=1; web.md says how to use it.
 *
 * Decision D1: AC1 / AC2 bring their own world. A temp CLAUDE_CONFIG_DIR
 * (no login, so the real claude answers with a synthetic, free reply) and a
 * temp repo committing this repo's .claude/settings.json; the plugin is
 * installed the way the manual step says (marketplace add, then install
 * --scope project in the runner's clone), then a NOVA (AC1) or Rho (AC2)
 * runner starts a ticket session on the real claude, and its init line
 * lists the skills. AC2's 「查 popover」 runs the plugin SKILL.md's own
 * search / retrieve commands with the session's env (needs network).
 * Each test its own hub with both runners (`fixtures/finish-world.ts`).
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import {
	copyFile,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { RunnerId } from "@fox/shared";
import { childEnv } from "../src/sessions.ts";
import {
	type FinishWorld,
	finishDevice,
	finishReady,
	finishRunner,
	finishSetup,
	finishTeardown,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { runningOn, sessionOut, worktreeOf } from "./fixtures/reassign.ts";
import {
	envDumpClaude,
	FAKE_CLAUDE,
	SPLIT_AUTH_CLAUDE,
	sessionEnv,
} from "./fixtures/session-env.ts";
import { run, waitFor } from "./fixtures/util.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SETTINGS = ".claude/settings.json";
const PLUGIN = "modern-web-guidance";
const PLUGIN_ID = `${PLUGIN}@googlechrome`;
const UPSTREAM = "GoogleChrome/modern-web-guidance";
const CLAUDE = process.env.CLAUDE_BIN || "claude";

/** process.env as it was before this file set CLAUDE_CONFIG_DIR / TMPDIR. */
const saved: Record<string, string | undefined> = {};
let top = "";
let configDir = "";
/**
 * A logged-in look for the runner's own `claude auth status` (FOX-105: a
 * runner whose claude is not logged in takes no ticket), while the
 * sessions keep the empty `configDir` and its free synthetic replies
 * (split-auth-claude.mjs: since FOX-107 a runner's claudeConfigDir reaches
 * its sessions too).
 */
let loginDir = "";
let dumps = "";

/** The repo's own settings enable the plugin from its upstream marketplace. */
function repoSettings() {
	const file = join(ROOT, SETTINGS);
	assert.ok(
		existsSync(file),
		`the repo has ${SETTINGS} (enabling ${PLUGIN_ID})`,
	);
	const s = JSON.parse(readFileSync(file, "utf8")) as {
		enabledPlugins?: Record<string, boolean>;
		extraKnownMarketplaces?: Record<
			string,
			{ source?: { source?: string; repo?: string } }
		>;
	};
	assert.equal(s.enabledPlugins?.[PLUGIN_ID], true, `${SETTINGS} enables it`);
	assert.equal(
		s.extraKnownMarketplaces?.googlechrome?.source?.repo,
		UPSTREAM,
		`${SETTINGS} names the googlechrome marketplace`,
	);
}

/** A `claude plugin …` command in `cwd` with the temp config dir; must exit 0. */
async function claudePlugin(cwd: string, ...args: string[]) {
	const r = await run(CLAUDE, ["plugin", ...args], {
		cwd,
		env: { ...childEnv(), CLAUDE_CONFIG_DIR: configDir },
	});
	assert.equal(
		r.code,
		0,
		`claude plugin ${args.join(" ")}: ${r.stdout}${r.stderr}`,
	);
}

type Init = {
	type: string;
	subtype?: string;
	skills?: string[];
	plugins?: { name: string; path: string; source?: string }[];
	plugin_errors?: unknown[];
};

/** The real claude's init line in the session's out.jsonl. */
const claudeInit = (w: FinishWorld, role: RunnerId, sid: string) =>
	waitFor(
		async () =>
			(await sessionOut(w, role, sid))
				.split("\n")
				.filter(Boolean)
				.map((l) => JSON.parse(l) as Init)
				.find((l) => l.type === "system" && l.subtype === "init"),
		`claude's init line in ${sid} on ${role}`,
		90_000,
	);

/**
 * A world whose repo commits the repo's settings.json, the plugin
 * installed for `role`'s clone (the manual step), `role`'s runner on the
 * real claude, and one ticket session it started. Returns the session id
 * and its init line.
 */
async function guidanceSession(role: RunnerId) {
	repoSettings();
	const w = await finishWorld({
		seed: async (work) => {
			await mkdir(join(work, ".claude"), { recursive: true });
			await copyFile(join(ROOT, SETTINGS), join(work, SETTINGS));
		},
	});
	await claudePlugin(w.clones[role], "marketplace", "add", UPSTREAM);
	await claudePlugin(
		w.clones[role],
		"install",
		PLUGIN_ID,
		"--scope",
		"project",
	);
	// Sessions inherit CLAUDE_CONFIG_DIR=configDir; only `auth …` sees loginDir.
	await finishRunner(w, role, {
		claude: envDumpClaude(dumps, process.execPath, [
			SPLIT_AUTH_CLAUDE,
			loginDir,
			CLAUDE,
		]),
	});
	const id = await finishReady(w, `${role} 的前端指南`);
	const sid = await runningOn(w, id, role);
	const init = await claudeInit(w, role, sid);
	return { w, sid, init };
}

/** The init line lists the plugin's skill and no plugin errors. */
function listsGuidance(init: Init) {
	assert.ok(
		init.skills?.some((s) => s.split(":").includes(PLUGIN)),
		`skills list ${PLUGIN}: ${JSON.stringify(init.skills)}`,
	);
	assert.deepEqual(
		init.plugin_errors ?? [],
		[],
		`no plugin errors: ${JSON.stringify(init.plugin_errors)}`,
	);
}

/** The `npx … <verb> "<…>" …` line of the plugin's SKILL.md. */
function skillCommand(skill: string, verb: string) {
	const m = skill.match(
		new RegExp(`npx -y ${PLUGIN}@latest ${verb} "<[a-z]+>"[^\\n\`]*`),
	);
	assert.ok(m, `SKILL.md has the ${verb} command`);
	return m[0].trim();
}

before(async () => {
	for (const k of ["TMPDIR", "CLAUDE_CONFIG_DIR", "DISABLE_TELEMETRY"])
		saved[k] = process.env[k];
	// Everything this file makes (finish-world's dirs too) goes under `top`.
	top = await mkdtemp(join(tmpdir(), "fox-e2e-web-guidance-"));
	process.env.TMPDIR = top;
	configDir = join(top, "claude-config");
	dumps = join(top, "env");
	await mkdir(configDir, { mode: 0o700 });
	await mkdir(dumps, { mode: 0o700 });
	loginDir = join(top, "claude-login");
	await mkdir(loginDir, { mode: 0o700 });
	await writeFile(
		join(loginDir, ".credentials.json"),
		JSON.stringify({
			claudeAiOauth: {
				accessToken: "test-access",
				refreshToken: "test-refresh",
				expiresAt: Date.now() + 3_600_000,
				refreshTokenExpiresAt: Date.now() + 30 * 86_400_000,
				subscriptionType: "max",
				// The real CLI counts a login only with its scopes.
				scopes: ["user:inference", "user:profile"],
			},
		}),
		{ mode: 0o600 },
	);
	// The runner's sessions see this config dir (childEnv copies process.env);
	// DISABLE_TELEMETRY must come from the runner, not from this process.
	process.env.CLAUDE_CONFIG_DIR = configDir;
	delete process.env.DISABLE_TELEMETRY;
	await finishSetup("fox-e2e-web-guidance-world-");
});
afterEach(finishTeardown);
after(async () => {
	for (const [k, v] of Object.entries(saved))
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	await rm(top, { recursive: true, force: true });
});

describe("modern-web-guidance in ticket sessions (FOX-83)", () => {
	test("a NOVA runner's ticket session, the repo's settings enabling the plugin (installed by the manual step), lists the modern-web-guidance skill with no plugin errors [FOX-83 AC1]", {
		timeout: 240_000,
	}, async () => {
		const { init } = await guidanceSession("nova");
		listsGuidance(init);
	});

	test("a Rho runner's ticket session lists modern-web-guidance, and the plugin's own search 「popover」 / retrieve, run with the session's env, return the popover guide [FOX-83 AC2]", {
		timeout: 300_000,
	}, async () => {
		const { w, sid, init } = await guidanceSession("rho");
		listsGuidance(init);
		const plugin = init.plugins?.find((p) => p.name === PLUGIN);
		assert.ok(plugin, `plugins has ${PLUGIN}: ${JSON.stringify(init.plugins)}`);
		const skill = await readFile(
			join(plugin.path, "skills", PLUGIN, "SKILL.md"),
			"utf8",
		);
		const env = await sessionEnv(dumps, sid);
		assert.equal(
			env.DISABLE_TELEMETRY,
			"1",
			"the session's env has no telemetry",
		);
		const cwd = worktreeOf(w, "rho", sid);
		const sh = (cmd: string) =>
			run("bash", ["-c", cmd], { cwd, env }).then((r) => {
				assert.equal(r.code, 0, `${cmd}: ${r.stderr}`);
				return r.stdout;
			});
		const found = JSON.parse(
			await sh(skillCommand(skill, "search").replace('"<query>"', '"popover"')),
		) as { id: string; description?: string }[];
		assert.ok(found.length > 0, "search 「popover」 finds guides");
		const hit =
			found.find((g) => /popover/i.test(`${g.id} ${g.description}`)) ??
			found[0];
		const guide = await sh(
			skillCommand(skill, "retrieve").replace(
				/"<[a-z]+>"/,
				JSON.stringify(hit.id),
			),
		);
		assert.match(guide, /popover/i, "the guide is about popover");
		assert.ok(guide.length > 200, `a real guide, not ${JSON.stringify(guide)}`);
	});
});

describe("runner sessions without telemetry (FOX-83)", () => {
	test("a ticket session and a plain session started by the runner get DISABLE_TELEMETRY=1 in their claude's env [FOX-83 AC3]", {
		timeout: 60_000,
	}, async () => {
		const w = await finishWorld();
		await finishRunner(w, "nova", {
			claude: envDumpClaude(dumps, process.execPath, [FAKE_CLAUDE]),
			claudeConfigDir: loginDir,
		});
		const id = await finishReady(w, "看環境");
		const sid = await runningOn(w, id, "nova");
		assert.equal(
			(await sessionEnv(dumps, sid)).DISABLE_TELEMETRY,
			"1",
			"the ticket session",
		);
		const d = await finishDevice(w);
		await waitFor(() => d.isOnline("nova"), "device sees NOVA");
		const ack = await d.command("session.create", {
			cwd: w.clones.nova,
			prompt: "hi",
		});
		assert.equal(ack.ok, true, ack.error ?? "");
		const plain = (ack.result as { sessionId: string }).sessionId;
		assert.equal(
			(await sessionEnv(dumps, plain)).DISABLE_TELEMETRY,
			"1",
			"the plain session",
		);
	});
});

describe("web.md's modern-web-guidance section (FOX-83)", () => {
	const read = (f: string) => readFileSync(join(ROOT, f), "utf8");

	/** The web.md section (heading to the next heading of its level or above) naming the plugin. */
	function section() {
		const lines = read(".claude/rules/web.md").split("\n");
		const heads = lines
			.map((l, i) => ({ i, m: l.match(/^(#{1,6})\s/) }))
			.filter((h) => h.m);
		for (const [n, h] of heads.entries()) {
			const level = h.m?.[1].length ?? 0;
			const end =
				heads.slice(n + 1).find((x) => (x.m?.[1].length ?? 0) <= level)?.i ??
				lines.length;
			const next = heads[n + 1]?.i ?? lines.length;
			// The heading's own text up to its first subheading names the plugin.
			if (lines.slice(h.i, next).join("\n").includes(PLUGIN))
				return lines.slice(h.i, end).join("\n");
		}
		return undefined;
	}

	test("doc-check passes; web.md has a section on modern-web-guidance (check it before UI / CSS layout / forms / 無障礙, Chrome 最新穩定版 with no fallback / polyfill, repo rules over the guide's examples, the guides/*.md rg fallback); AGENTS.md names the plugin and web.md [FOX-83 AC4]", async () => {
		const r = await run(
			process.execPath,
			[join(ROOT, ".claude/scripts/check/doc-check/check.mjs")],
			{ cwd: ROOT },
		);
		assert.equal(r.code, 0, `doc-check: ${r.stdout}${r.stderr}`);
		const s = section();
		assert.ok(s, `.claude/rules/web.md has a section naming ${PLUGIN}`);
		for (const [what, re] of [
			["UI", /UI/],
			["CSS", /CSS/],
			["表單", /表單|form/i],
			["無障礙", /無障礙|a11y|accessibility/i],
			["Chrome 最新穩定版", /Chrome\s*最新穩定版|最新.{0,6}Chrome.{0,6}穩定/],
			["fallback", /fallback/i],
			["polyfill", /polyfill/i],
			["repo rules first", /優先|高於|override|over the/i],
			["the guide's examples", /範例|example/i],
			["guides/*.md", /guides\//],
			["rg", /\brg\b/],
		] as const)
			assert.match(s, re, `the section mentions ${what}`);
		const agents = read("AGENTS.md");
		assert.match(agents, new RegExp(PLUGIN), `AGENTS.md names ${PLUGIN}`);
		assert.match(agents, /web\.md/, "AGENTS.md points at web.md");
	});
});
