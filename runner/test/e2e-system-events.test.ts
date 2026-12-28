/**
 * FOX-12 end to end: claude's system events in the 對話 tab, in headless
 * Chromium. One hub with web build, a NOVA runner with the fake claude
 * (its EMIT / AFTER directives write the real CLI's stdout lines), the page
 * paired with it, and a DeviceClient to start the sessions. Assertions go
 * by visible text and by "not an owner's bubble" (`.msg.user`), not by the
 * new items' class names.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	type SessionHistory,
	type SigningKey,
} from "@fox/shared";
import type { Page } from "playwright";
import { RunnerStore } from "../../hub/src/runners.ts";
import type { DeviceClient } from "../src/devtools/device.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, ownerHeaders } from "./fixtures/access.ts";
import {
	type AdminPage,
	buildWeb,
	closeBrowser,
	launchBrowser,
	openAdmin,
	pairInPage,
	webDirs,
} from "./fixtures/browser.ts";
import { connectDevice, startHub, type TestHub } from "./fixtures/hub.ts";
import { namedRepos } from "./fixtures/repos.ts";
import { gitRepo, sleep, waitFor } from "./fixtures/util.ts";

const named = namedRepos();
const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);

let tmp: string;
let repo: string;
let server: TestHub["server"] | undefined;
let made: TestHub["made"] | undefined;
let runner: Runner | undefined;
let device: DeviceClient | undefined;
let admin: AdminPage | undefined;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-sysev-"));
	repo = await gitRepo(join(tmp, "repo"));
	const store = new RunnerStore(join(tmp, "hub.db"));
	web = await webDirs();
	const built = buildWeb(web);
	const hub = await startHub({
		web,
		runners: store,
		repos: named.repos,
		log: () => {},
	});
	server = hub.server;
	made = hub.made;
	const paths: RunnerPaths = {
		configDir: join(tmp, "config"),
		stateDir: join(tmp, "state"),
	};
	await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
	const deviceKey: SigningKey = await generateSigningKey();
	await writeFile(
		join(paths.configDir, "devices.json"),
		JSON.stringify([
			{ kid: deviceKey.kid, pub: deviceKey.pub, name: "cli", pairedAt: "x" },
		]),
		{ mode: 0o600 },
	);
	const runnerKey = await loadOrCreateRunnerKey(paths.configDir);
	store.add(runnerKey.pub, "NOVA", "nova");
	runner = new Runner({
		paths,
		hubUrl: `${hub.base}/runner/ws`,
		hubHeaders: async () => ({
			"Cf-Access-Jwt-Assertion": await jwt(
				{ common_name: "fox.access" },
				"aud-runner",
			),
		}),
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: () => {},
		slashProbeTimeoutMs: 1500,
		selfCheckIntervalMs: 60_000,
	});
	await runner.start();
	device = await connectDevice(hub.base, deviceKey, runnerKey.pub);
	await built;
	await launchBrowser().catch(() => {});
	try {
		admin = await openAdmin(hub.http, ownerHeaders);
		await pairInPage(admin.page, controlSocket(paths), "Playwright FOX-12");
		await admin.page.locator("nav.tabs").waitFor({ state: "visible" });
	} catch {
		// Each test fails on its own (launchBrowser says why).
	}
});

after(() => named.remove());
after(async () => {
	await admin?.context.close();
	await closeBrowser();
	device?.close();
	await runner?.stop();
	made?.close();
	server?.close();
	if (tmp) await rm(tmp, { recursive: true, force: true });
	if (web) await rm(web.distDir, { recursive: true, force: true });
});

/** A browser test: without Chromium it fails with the install command. */
const btest = (name: string, fn: (page: Page) => Promise<void>) =>
	test(name, async () => {
		await launchBrowser();
		assert.ok(admin, "the page paired in before()");
		await fn(admin.page);
		await sleep(100);
		assert.deepEqual(admin.errors, []);
	});

const dev = () => device as DeviceClient;
const resultCount = async (sessionId: string) =>
	(
		await dev().request<SessionHistory, "session.history">("session.history", {
			sessionId,
			fromSeq: 0,
		})
	).events.filter((e) => (e.event as { type?: string }).type === "result")
		.length;

/** One fake-claude directive line writing `o` as a raw stdout line. */
const line = (kind: "EMIT" | "AFTER", o: object) =>
	`${kind} ${Buffer.from(JSON.stringify(o)).toString("base64")}`;

/** A session whose first message is `label` plus directive lines. */
async function start(label: string, lines: string[], results = 1) {
	const { sessionId } = await dev().request<
		{ sessionId: string },
		"session.create"
	>("session.create", { cwd: repo, prompt: [label, ...lines].join("\n") });
	await waitFor(
		async () => (await resultCount(sessionId)) >= results,
		`${results} result(s)`,
	);
	return sessionId;
}

const chat = (page: Page) => page.locator("fox-app main > fox-chat");
const pane = (page: Page) => chat(page).locator("section.pane.chat");
const items = (page: Page) => pane(page).locator(".items");
/** The transcript's items (the outbox aside). */
const children = (page: Page) => items(page).locator(":scope > *:not(.outbox)");
/** Items that are not an owner's bubble. */
const nonUser = (page: Page) =>
	items(page).locator(":scope > *:not(.outbox):not(.msg.user)");
const userRows = (page: Page) => items(page).locator(".msg.user");

/** Open the session and wait until its last assistant text and result show. */
async function show(page: Page, id: string, lastText: string, results = 1) {
	await page
		.locator("nav.tabs")
		.getByRole("button", { name: "Chat", exact: true })
		.click();
	await chat(page).waitFor();
	await chat(page).locator(`button.session[data-session="${id}"]`).click();
	await waitFor(
		async () =>
			(await chat(page)
				.locator(`button.session.active[data-session="${id}"]`)
				.count()) === 1,
		"row active",
	);
	await items(page)
		.locator(".msg.assistant")
		.filter({ hasText: lastText })
		.waitFor();
	await waitFor(
		async () => (await items(page).locator(".result").count()) >= results,
		"results shown",
	);
	await sleep(200);
}

const userTexts = async (page: Page) =>
	(await userRows(page).allTextContents()).join("\n");
const allText = async (page: Page) => (await items(page).textContent()) ?? "";

/** Item count of a plain session (same shape: one message, echo, result). */
async function controlCount(page: Page, label: string) {
	const id = await start(label, []);
	await show(page, id, `echo: ${label}`);
	return children(page).count();
}

const SUMMARY =
	"This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary: the owner asked for FOX-12.";
const HOOK = {
	type: "system",
	subtype: "stop_hook_summary",
	hook_count: 1,
	hook_infos: [{ command: "/srv/hooks/stop.sh" }],
	hook_errors: [] as string[],
	prevented_continuation: false,
	stop_reason: "",
	has_output: false,
	level: "info",
};
const BG_SUMMARY = 'Background command "npm test" completed (exit code 0)';

describe("system events in the chat (FOX-12)", () => {
	btest(
		"auto compact shows a divider with 自動壓縮 and the token count, summary not a user message [FOX-12 AC1]",
		async (page) => {
			const id = await start("AC1 compact", [
				line("EMIT", {
					type: "system",
					subtype: "compact_boundary",
					compact_metadata: {
						trigger: "auto",
						pre_tokens: 368706,
						post_tokens: 12060,
					},
				}),
				line("EMIT", {
					type: "user",
					isSynthetic: true,
					message: {
						role: "user",
						content: [{ type: "text", text: SUMMARY }],
					},
				}),
			]);
			await show(page, id, "echo: AC1 compact");
			assert.doesNotMatch(
				await userTexts(page),
				/session is being continued/,
				"the compact summary is not an owner's message",
			);
			const divider = nonUser(page).filter({ hasText: "Auto compact" });
			assert.equal(await divider.count(), 1, "one 自動壓縮 divider");
			const text = (await divider.textContent()) ?? "";
			assert.match(
				text.replaceAll(/[,，\s]/g, ""),
				/368706/,
				`the token count in "${text}"`,
			);
		},
	);

	btest(
		"a stop hook without errors adds no item [FOX-12 AC2]",
		async (page) => {
			const base = await controlCount(page, "AC2 control");
			const id = await start("AC2 clean stop", [line("EMIT", HOOK)]);
			await show(page, id, "echo: AC2 clean stop");
			assert.equal(await children(page).count(), base, "no extra item");
			const shown = (await nonUser(page).allTextContents()).join("\n");
			assert.doesNotMatch(shown, /hook/i);
			assert.doesNotMatch(shown, /\/srv\/hooks/);
		},
	);

	btest(
		"a stop hook with errors shows the error text, not the command path [FOX-12 AC2]",
		async (page) => {
			const id = await start("AC2 failing stop", [
				line("EMIT", { ...HOOK, hook_errors: ["stop.sh failed: exit 2"] }),
			]);
			await show(page, id, "echo: AC2 failing stop");
			assert.equal(
				await nonUser(page)
					.filter({ hasText: "stop.sh failed: exit 2" })
					.count(),
				1,
				"the hook error is shown",
			);
			assert.doesNotMatch(await allText(page), /\/srv\/hooks\/stop\.sh/);
		},
	);

	btest(
		"an API retry shows the attempt, the max and the error [FOX-12 AC3]",
		async (page) => {
			const id = await start("AC3 retry", [
				line("EMIT", {
					type: "system",
					subtype: "api_retry",
					attempt: 2,
					max_retries: 10,
					retry_delay_ms: 1200,
					error_status: 529,
					error: "Overloaded",
				}),
			]);
			await show(page, id, "echo: AC3 retry");
			const retry = nonUser(page).filter({ hasText: "API retry" });
			assert.equal(await retry.count(), 1, "one API 重試 item");
			const text = (await retry.textContent()) ?? "";
			assert.match(text, /2/, `attempt in "${text}"`);
			assert.match(text, /10/, `max in "${text}"`);
			assert.match(
				(await nonUser(page).allTextContents()).join("\n"),
				/Overloaded/,
			);
		},
	);

	btest(
		"a turn claude starts after a background task opens with the task's summary as system text, not a user bubble [FOX-12 AC4]",
		async (page) => {
			const id = await start(
				"AC4 background",
				[
					line("AFTER", {
						type: "user",
						isReplay: true,
						origin: { kind: "task-notification", producer: "session-task" },
						message: {
							role: "user",
							content: `<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>toolu_x</tool-use-id>\n<output-file>/tmp/x.output</output-file>\n<status>completed</status>\n<summary>${BG_SUMMARY}</summary>\n</task-notification>`,
						},
					}),
				],
				2,
			);
			await show(page, id, "self turn done", 2);
			assert.doesNotMatch(await userTexts(page), /task-notification/);
			assert.doesNotMatch(await userTexts(page), /npm test/);
			const note = nonUser(page).filter({ hasText: BG_SUMMARY });
			assert.equal(await note.count(), 1, "the summary as a system item");
			const reply = items(page)
				.locator(".msg.assistant")
				.filter({ hasText: "self turn done" });
			assert.equal(
				await note.evaluate(
					(a, b) =>
						Boolean(
							a.compareDocumentPosition(b as Node) &
								Node.DOCUMENT_POSITION_FOLLOWING,
						),
					await reply.elementHandle(),
				),
				true,
				"the summary comes before that turn's reply",
			);
		},
	);

	btest(
		"unknown or unlisted system subtypes add no item [FOX-12 AC5]",
		async (page) => {
			const base = await controlCount(page, "AC5 control");
			const id = await start("AC5 unknown", [
				line("EMIT", {
					type: "system",
					subtype: "some_future_event",
					text: "x",
				}),
				line("EMIT", { type: "system", subtype: "thinking_tokens", tokens: 5 }),
				line("EMIT", { type: "system", subtype: "task_progress" }),
			]);
			await show(page, id, "echo: AC5 unknown");
			assert.equal(await children(page).count(), base, "no extra item");
			assert.doesNotMatch(
				(await nonUser(page).allTextContents()).join("\n"),
				/some_future_event|thinking_tokens|task_progress/,
			);
		},
	);
});
