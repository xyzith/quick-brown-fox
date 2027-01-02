/**
 * The Reports tab and its Ask (FOX-419) as their e2e tests drive them: every
 * name the tests rely on is here and nowhere else.
 */
import assert from "node:assert/strict";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ack } from "@fox/shared";
import type { Page } from "playwright";
import type { DeviceClient } from "../../src/devtools/device.ts";
import { controlSocket } from "../../src/paths.ts";
import { agentPage, agentTab } from "./agents.ts";
import type { AdminPage } from "./browser.ts";
import { chatOpened } from "./concepts.ts";
import { type FinishWorld, finishRunner, finishWorld } from "./finish-world.ts";
import { sessionOut } from "./reassign.ts";
import { receivedBy } from "./session-stopped.ts";
import { button } from "./tickets-ui.ts";
import { putFile, waitFor, wholeLines } from "./util.ts";

/** How long a page step may take (ms). */
export const REPORTS_STEP = 5_000;

// Hub

/** The createApp option naming the folder; without it a hub has no reports. */
export const reportsHubOption = (dir: string) => ({ reportsDir: dir });

/**
 * GET REPORTS_API → ReportList; GET REPORTS_API/:source/:name → `{text}`,
 * `name` a date or a fixed page's name; anything not listed → 404.
 */
export const REPORTS_API = "/admin/api/reports";

export const reportsFolder = async () =>
	join(await mkdtemp(join(tmpdir(), "fox-reports-")), "reports");

export const reportsPut = (
	dir: string,
	source: string,
	name: string,
	text: string,
) => putFile(join(dir, source, `${name}.md`), text);

export interface ReportsWorld extends AdminPage {
	w: FinishWorld;
	dir: string;
}

/** A hub reading `dir`, its NOVA runner and a page paired with it. */
export async function reportsWorld(dir: string): Promise<ReportsWorld> {
	const w = await finishWorld({ hub: reportsHubOption(dir) });
	await finishRunner(w, "nova");
	const admin = await agentPage(w.http, controlSocket(w.paths.nova), "nova");
	admin.page.setDefaultTimeout(REPORTS_STEP);
	return { w, dir, ...admin };
}

// Page

const reportsTab = (page: Page) => page.locator("fox-app main > fox-reports");
/** The open report or fixed page, rendered. */
export const reportsBody = (page: Page) =>
	reportsTab(page).locator(".md").filter({ visible: true });
const reportsAskButton = (page: Page) => button(reportsTab(page), "Ask");
const reportsQuestion = (page: Page) =>
	reportsTab(page).getByRole("textbox", { name: "Question", exact: true });
export const reportsClickTab = (page: Page) => agentTab(page, "Reports");

export const reportsShown = (page: Page, text: string) =>
	reportsBody(page)
		.filter({ hasText: text })
		.waitFor({ timeout: REPORTS_STEP });

/** Ask → `question` typed → Send. */
async function reportsSend(page: Page, question: string) {
	if (!(await reportsQuestion(page).isVisible()))
		await reportsAskButton(page).click();
	await reportsQuestion(page).fill(question);
	await button(reportsTab(page), "Send").click();
}

/** reportsSend → the new chat: its id, first process and first message. */
export async function reportsAsk(r: ReportsWorld, question: string) {
	await reportsSend(r.page, question);
	return reportsSession(r.w, await chatOpened(r.page));
}

// Session

/** The signed command that starts an Ask session. */
export const reportsCreate = (
	d: DeviceClient,
	prompt: string,
	agent?: string,
): Promise<Ack> =>
	d.command(
		"session.create",
		{ cwd: ".", prompt, report: true, ...(agent && { agent }) },
		REPORTS_STEP,
		"nova",
	);

export interface ReportsInit {
	type: string;
	argv: string[];
	claudeEnv: Record<string, string>;
	cwd: string;
	resumed: boolean;
}

export const reportsInits = async (w: FinishWorld, sid: string) =>
	wholeLines(await sessionOut(w, "nova", sid))
		.map((l) => JSON.parse(l) as ReportsInit & { subtype?: string })
		.filter((l) => l.type === "system" && l.subtype === "init");

async function reportsSession(w: FinishWorld, sid: string) {
	const init = await waitFor(
		async () => (await reportsInits(w, sid))[0],
		`init of ${sid}`,
		REPORTS_STEP,
	);
	const first = await waitFor(
		async () => (await receivedBy(w, sid))[0],
		`first message of ${sid}`,
		REPORTS_STEP,
	);
	return { sid, init, first };
}

/** What follows `flag` in `argv` up to the next flag; undefined without it. */
function flagValues(argv: string[], flag: string): string[] | undefined {
	const at = argv.findIndex((a) => a === flag || a.startsWith(`${flag}=`));
	if (at < 0) return undefined;
	if (argv[at] !== flag) return [argv[at].slice(flag.length + 1)];
	const end = argv.findIndex((a, i) => i > at && a.startsWith("-"));
	return argv.slice(at + 1, end < 0 ? undefined : end);
}

/** claude got web lookup and asking the owner, and nothing else. */
export async function reportsAssertLimited(
	w: FinishWorld,
	{ argv, claudeEnv, cwd }: ReportsInit,
	when: string,
) {
	const tools = flagValues(argv, "--tools");
	assert.ok(tools, `${when}: --tools limits the tools: ${argv.join(" ")}`);
	assert.deepEqual(
		tools
			.flatMap((t) => t.split(/[\s,]+/))
			.filter(Boolean)
			.sort(),
		["AskUserQuestion", "WebFetch", "WebSearch"],
		`${when}: the tools`,
	);
	assert.ok(argv.includes("--strict-mcp-config"), `${when}: no MCP`);
	assert.equal(
		claudeEnv.CLAUDE_CODE_DISABLE_ATTACHMENTS,
		"1",
		`${when}: an @path in a message reads no file`,
	);
	for (const flag of ["--mcp-config", "--add-dir"])
		assert.equal(flagValues(argv, flag), undefined, `${when}: no ${flag}`);
	assert.deepEqual(
		flagValues(argv, "--permission-prompt-tool"),
		["stdio"],
		`${when}: its questions reach the owner`,
	);
	const settings = flagValues(argv, "--setting-sources");
	assert.ok(
		!settings || settings.join().split(",").includes("user"),
		`${when}: the owner's global settings are read`,
	);
	assert.deepEqual(await readdir(cwd), [], `${when}: an empty folder`);
	assert.notEqual(cwd, w.homes.nova, `${when}: not the home`);
	assert.ok(!cwd.startsWith(w.clones.nova), `${when}: not in a repo`);
}

/**
 * `first` holds `text` whole between two lines sharing a mark the text does
 * not have, says it is data, and has `question` outside them; the marks.
 */
export function reportsAssertFenced(
	first: string,
	text: string,
	question: string,
): string[] {
	const report = text.trim();
	const at = first.indexOf(report);
	assert.ok(at >= 0, `the full report is in the first message: ${first}`);
	const before = first.slice(0, at);
	const after = first.slice(at + report.length);
	const words = (line = ""): string[] => line.match(/[\w-]{6,}/g) ?? [];
	const close = words(after.trim().split("\n")[0]);
	const marks = words(before.trim().split("\n").at(-1)).filter(
		(m) => close.includes(m) && !report.includes(m),
	);
	assert.ok(marks.length, `a marked line on both sides: ${before}…${after}`);
	const around = `${before}\n${after}`;
	assert.ok(around.includes(question), `the question: ${around}`);
	assert.match(around, /\bdata\b/i);
	assert.match(around, /\binstructions?\b/i);
	return marks;
}
