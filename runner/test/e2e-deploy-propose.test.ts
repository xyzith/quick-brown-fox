/**
 * FOX-131 in headless Chromium: the deploy script written by an agent. A
 * repo's settings page opens a read-only session (「Write with agent」) that
 * proposes a script with `fox-runner repo deploy propose`; the hub keeps
 * one unsigned proposal per repo, the page shows it with its diff, and only
 * the owner's Save signs it. Until then Accept runs the script signed
 * before. Each test its own hub with one runner the page is paired with
 * (`fixtures/repo-world.ts`); the session is a fake claude, the CLI calls
 * are the real CLI with that session's own env.
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import type { Page } from "playwright";
import { closeBrowser } from "./fixtures/browser.ts";
import { sessionInit } from "./fixtures/hub.ts";
import {
	markerLines,
	markerScript,
	type RepoWorld,
	repoAdded,
	repoDevice,
	repoHandIn,
	repoListed,
	repoPage,
	repoReady,
	repoRunner,
	repoSays,
	repoSetup,
	repoStatus,
	repoTeardown,
	repoTicket,
	repoWorld,
} from "./fixtures/repo-world.ts";
import { git, runnerCli, sleep, waitFor } from "./fixtures/util.ts";

const APP = { name: "demo-app", path: "work/demo-app" };
const OTHER = { name: "other-repo", path: "work/other-repo" };
/** How long a page step may take (ms). */
const STEP = 5_000;
const SHARED = "# shared-line\n";

before(async () => {
	await repoSetup("fox-e2e-deploy-propose-", { web: true });
});
afterEach(repoTeardown);
after(async () => {
	await closeBrowser();
});

const main = (page: Page) => page.locator("fox-app main");
const card = (page: Page) =>
	main(page).locator("section.runner-card.repo-deploy-card");
const proposal = (page: Page) => card(page).locator("div.repo-proposal");
const scriptBox = (page: Page) => card(page).locator("textarea[name=deploy]");

/** demo-app with the signed script `v1`, its runner, the device and a page. */
async function proposeWorld() {
	const w = await repoWorld({ clone: [APP.path, OTHER.path] });
	const marker = join(w.dir, "marker");
	const script = (tag: string) => SHARED + markerScript(marker, tag);
	await repoAdded(w, { ...APP, url: w.up, deploy: script("v1") });
	await repoRunner(w);
	const d = await repoDevice(w);
	const page = await repoPage(w);
	return { w, marker, script, d, page };
}

/** Opens repo `name`'s settings page (a hash change: the page stays loaded). */
async function toSettings(page: Page, name = APP.name) {
	await page.goto(`/admin#/repos/${name}`);
	await main(page)
		.locator("section.repo-basic h3", { hasText: name })
		.waitFor({ timeout: STEP });
	await scriptBox(page).waitFor({ timeout: STEP });
}

/** What claude got in session `sid`: its init line and its first user message. */
async function claudeGot(w: RepoWorld, sid: string) {
	const lines = () =>
		readFile(join(w.paths.stateDir, "sessions", sid, "out.jsonl"), "utf8")
			.catch(() => "")
			.then((s) =>
				s
					.split("\n")
					.slice(0, -1)
					.map((l) => JSON.parse(l) as Record<string, unknown>),
			);
	const find = (type: string, what: string) =>
		waitFor(
			async () => (await lines()).find((l) => l.type === type),
			`${what} of ${sid}`,
			STEP,
		);
	const init = (await find("system", "init")) as unknown as {
		argv: string[];
		cwd: string;
		foxEnv: Record<string, string>;
	};
	const user = (await find("user", "first message")) as unknown as {
		message: { content: { type: string; text?: string }[] };
	};
	return {
		...init,
		env: init.foxEnv,
		first: user.message.content.map((c) => c.text ?? "").join(""),
	};
}

/** Presses 「Write with agent」 on `name`'s settings page, picks nova, Start. */
async function writeWithAgent(w: RepoWorld, page: Page, name = APP.name) {
	await toSettings(page, name);
	await card(page)
		.getByRole("button", { name: "Write with agent", exact: true })
		.click({ timeout: STEP });
	await main(page)
		.getByLabel("Runner")
		.and(page.locator("select"))
		.selectOption("nova", { timeout: STEP });
	await main(page)
		.getByRole("button", { name: "Start", exact: true })
		.click({ timeout: STEP });
	await page.waitForURL(/#\/chat\/[^/]+$/, { timeout: STEP });
	const sessionId = decodeURIComponent(
		new URL(page.url()).hash.slice("#/chat/".length),
	);
	return { sessionId, ...(await claudeGot(w, sessionId)) };
}

const propose = (env: Record<string, string>, note: string, script: string) =>
	runnerCli(
		env,
		["repo", "deploy", "propose", "--note", note, "--script", "-"],
		script,
	);

/** propose() that must succeed, with JSON on stdout. */
async function proposed(
	env: Record<string, string>,
	note: string,
	script: string,
) {
	const r = await propose(env, note, script);
	assert.equal(r.code, 0, r.stderr);
	JSON.parse(r.stdout);
}

/** The page shows the proposal whose note is `note`. */
const showsNote = (page: Page, note: string) =>
	proposal(page)
		.filter({ hasText: note, visible: true })
		.waitFor({ timeout: STEP });
const noProposal = (page: Page) =>
	proposal(page).waitFor({ state: "hidden", timeout: STEP });

const diffText = async (page: Page, kind: "add" | "del") =>
	(
		await proposal(page)
			.locator(`fox-diff .diff-line.${kind} .diff-code`)
			.allTextContents()
	).join("\n");

const signedScript = async (w: RepoWorld, name = APP.name) => {
	const r = await repoListed(w, name);
	assert.equal(r?.signed, true, "still signed");
	return (r?.deploy ?? "").trim();
};

/** The tags the deploy scripts wrote, in order. */
const tagsRun = async (marker: string) =>
	(await markerLines(marker)).map((l) => l.split(" ")[1]);

describe("the deploy script written by an agent (FOX-131)", () => {
	test("Write with agent, a runner, Start: a new chat titled 'Deploy script: demo-app' opens; claude is told when the script runs and the current script [FOX-131 AC1]", async () => {
		const { w, script, d, page } = await proposeWorld();
		const s = await writeWithAgent(w, page);
		await main(page)
			.locator("fox-chat")
			.getByText(`Deploy script: ${APP.name}`)
			.filter({ visible: true })
			.first()
			.waitFor({ timeout: STEP });
		const { sessions } = await d.request<
			{ sessions: { sessionId: string; title?: string }[] },
			"session.list"
		>("session.list", {});
		assert.equal(
			sessions.find((x) => x.sessionId === s.sessionId)?.title,
			`Deploy script: ${APP.name}`,
		);
		assert.ok(s.first.includes(script("v1").trim()), "the current script");
		const told = `${s.first}\n${s.argv[s.argv.indexOf("--append-system-prompt") + 1]}`;
		assert.match(told, /FOX_TICKET/);
		assert.match(told, /Accept/);
		assert.match(told, /\bbash\b/);
		assert.match(told, /repo deploy propose/);
	});

	test("that session cannot edit: Edit, Write and NotebookEdit are disallowed, it runs outside the repo (--add-dir), and the repo is unchanged [FOX-131 AC2]", async () => {
		const { w, script, page } = await proposeWorld();
		const clone = join(w.home, APP.path);
		const head = git(clone, "rev-parse", "HEAD");
		const s = await writeWithAgent(w, page);
		// The flag's values: up to the next flag.
		const valuesOf = (flag: string) => {
			const at = s.argv.indexOf(flag);
			assert.notEqual(at, -1, `${flag} given`);
			const rest = s.argv.slice(at + 1);
			const end = rest.findIndex((a) => a.startsWith("--"));
			return end === -1 ? rest : rest.slice(0, end);
		};
		const denied = valuesOf("--disallowedTools");
		for (const t of ["Edit", "Write", "NotebookEdit"])
			assert.ok(denied.includes(t), `${t} disallowed`);
		assert.deepEqual(valuesOf("--add-dir"), [clone]);
		assert.ok(
			s.cwd !== clone && !s.cwd.startsWith(`${clone}/`),
			`cwd ${s.cwd} is outside the repo`,
		);
		await proposed(s.env, "note-unchanged", script("v2"));
		assert.equal(git(clone, "status", "--porcelain"), "");
		assert.equal(git(clone, "rev-parse", "HEAD"), head);
	});

	test("repo deploy propose: the open settings page shows the note and the diff by itself; Accept still runs the signed script [FOX-131 AC3]", async () => {
		const { w, marker, script, d, page } = await proposeWorld();
		const s = await writeWithAgent(w, page);
		await toSettings(page);
		await noProposal(page);
		await proposed(s.env, "note-first: create the folder", script("v2"));
		await showsNote(page, "note-first: create the folder");
		const add = await diffText(page, "add");
		const del = await diffText(page, "del");
		assert.match(add, /deploy-v2-ran/);
		assert.match(del, /deploy-v1-ran/);
		assert.doesNotMatch(add + del, /shared-line/, "a diff, not two scripts");
		assert.equal(await signedScript(w), script("v1").trim());

		const id = await repoHandIn(w, APP, "With a proposal", "pending.txt");
		await d.accept(repoTicket(w, id));
		await repoStatus(w, id, "done");
		await repoSays(w, id, /deployed/);
		assert.deepEqual(await tagsRun(marker), ["v1"]);
		await showsNote(page, "note-first: create the folder");
	});

	test("a second proposal replaces the first, on the open page and after a reload [FOX-131 AC4]", async () => {
		const { w, script, page } = await proposeWorld();
		const s = await writeWithAgent(w, page);
		await toSettings(page);
		await proposed(s.env, "note-first", script("v2"));
		await showsNote(page, "note-first");
		await proposed(s.env, "note-second", script("v3"));
		const onlySecond = async () => {
			await showsNote(page, "note-second");
			assert.equal(await proposal(page).count(), 1);
			const text = (await proposal(page).textContent()) ?? "";
			assert.doesNotMatch(text, /note-first|deploy-v2-ran/);
			assert.match(await diffText(page, "add"), /deploy-v3-ran/);
		};
		await onlySecond();
		await page.reload();
		await onlySecond();
	});

	test("Use proposal fills the box and stores nothing; Save signs it and clears the proposal; the next Accept runs the new script [FOX-131 AC5]", async () => {
		const { w, marker, script, d, page } = await proposeWorld();
		const s = await writeWithAgent(w, page);
		await proposed(s.env, "note-use", script("v2"));
		await toSettings(page);
		await showsNote(page, "note-use");
		await proposal(page)
			.getByRole("button", { name: "Use proposal", exact: true })
			.click({ timeout: STEP });
		await waitFor(
			async () =>
				(await scriptBox(page).inputValue()).trim() === script("v2").trim(),
			"the box holds the proposal",
			STEP,
		);
		assert.equal(
			await signedScript(w),
			script("v1").trim(),
			"not stored before Save",
		);
		await main(page)
			.getByRole("button", { name: "Save", exact: true })
			.click({ timeout: STEP });
		await waitFor(
			async () => (await signedScript(w)) === script("v2").trim(),
			"saved and signed",
			STEP,
		);
		await noProposal(page);
		await page.reload();
		await scriptBox(page).waitFor({ timeout: STEP });
		await waitFor(
			async () => /v2/.test(await scriptBox(page).inputValue()),
			"the saved script after a reload",
			STEP,
		);
		await noProposal(page);

		const id = await repoHandIn(w, APP, "After Save", "saved.txt");
		await d.accept(repoTicket(w, id));
		await repoStatus(w, id, "done");
		await repoSays(w, id, /deployed/);
		assert.deepEqual(await tagsRun(marker), ["v2"]);
	});

	test("Discard: the proposal is gone, after a reload too; the signed script is as it was [FOX-131 AC6]", async () => {
		const { w, script, page } = await proposeWorld();
		const before = await repoListed(w, APP.name);
		const s = await writeWithAgent(w, page);
		await proposed(s.env, "note-discard", script("v2"));
		await toSettings(page);
		await showsNote(page, "note-discard");
		await proposal(page)
			.getByRole("button", { name: "Discard", exact: true })
			.click({ timeout: STEP });
		await noProposal(page);
		await page.reload();
		await waitFor(
			async () => /v1/.test(await scriptBox(page).inputValue()),
			"the settings after a reload",
			STEP,
		);
		await sleep(300);
		await noProposal(page);
		const now = await repoListed(w, APP.name);
		assert.equal(now?.deploy, before?.deploy);
		assert.equal(now?.signed, true);
		assert.deepEqual(now?.config, before?.config, "the same signature");
	});

	test("a planner, a ticket session and a call with no valid token are refused, saying why; the page shows no proposal [FOX-131 AC7]", async () => {
		const { w, script, d, page } = await proposeWorld();
		const ack = await d.command("session.create", {
			cwd: join(w.home, APP.path),
			prompt: "let us plan",
			planner: true,
		});
		assert.equal(ack.ok, true, ack.error ?? "");
		const planner = (
			await sessionInit(d, (ack.result as { sessionId: string }).sessionId)
		).foxEnv;
		assert.ok(planner.FOX_SESSION_TOKEN);
		const id = await repoReady(w, "A ticket session", APP.name);
		const sid = await waitFor(
			() => {
				const t = repoTicket(w, id);
				return t.status === "running" && t.sessions.at(-1);
			},
			"the ticket runs",
			STEP,
		);
		const ticket = (await claudeGot(w, sid)).env;
		assert.ok(ticket.FOX_SESSION_TOKEN);
		for (const [who, env] of [
			["planner", planner],
			["ticket session", ticket],
			["no token", { ...planner, FOX_SESSION_TOKEN: "" }],
			["unknown token", { ...planner, FOX_SESSION_TOKEN: "made-up" }],
		] as const) {
			const r = await propose(env, "note-refused", script("evil"));
			assert.notEqual(r.code, 0, who);
			assert.match(r.stderr, /Write with agent/, who);
		}
		await toSettings(page);
		await sleep(300);
		await noProposal(page);
		assert.equal(await signedScript(w), script("v1").trim());
	});

	test("a session opened by another repo's button proposes for that repo only [FOX-131 AC7]", async () => {
		const { w, script, page } = await proposeWorld();
		await repoAdded(w, { ...OTHER, url: w.up, deploy: "" });
		const s = await writeWithAgent(w, page, OTHER.name);
		await proposed(s.env, "note-other", script("v2"));
		await toSettings(page, OTHER.name);
		await showsNote(page, "note-other");
		await toSettings(page);
		await sleep(300);
		await noProposal(page);
		assert.equal(await signedScript(w), script("v1").trim());
	});
});
