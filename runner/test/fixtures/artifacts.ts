/**
 * FOX-323: what a ticket's session leaves for the owner (its artifacts): the
 * session's own CLI, the ticket page's Artifacts card and a real Accept.
 */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Locator, Page } from "playwright";
import { controlSocket } from "../../src/paths.ts";
import { agentPage } from "./agents.ts";
import {
	type AnswerTicket,
	answerCount,
	answerShown,
	answerTicket,
	CANDIDATES,
} from "./art-answer.ts";
import type { AdminPage } from "./browser.ts";
import { finishDone, finishTicket } from "./finish-world.ts";
import { noisyPng } from "./png.mjs";
import { worktreeOf } from "./reassign.ts";
import { ticketDetail, ticketHead } from "./tickets-ui.ts";
import { git, runnerCli } from "./util.ts";

export type ArtifactColor = (typeof CANDIDATES)[number];
export const [RED, GREEN] = CANDIDATES as [ArtifactColor, ArtifactColor];

const artifactPng = (color: ArtifactColor) => noisyPng(96, 96, 8, 1, color);

/** Writes a picture at `path` of the session's worktree; its absolute path. */
export async function artifactFile(
	t: AnswerTicket,
	path: string,
	color: ArtifactColor,
) {
	const file = join(worktreeOf(t.a.w, "nova", t.sid), path);
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, artifactPng(color));
	return file;
}

/** The session runs `ticket artifact` with these flags, and it works. */
export async function artifactAdd(
	t: AnswerTicket,
	title: string,
	path: string,
	...flags: string[]
) {
	const r = await runnerCli(t.env, [
		"ticket",
		"artifact",
		"--title",
		title,
		"--path",
		path,
		...flags,
	]);
	assert.equal(r.code, 0, `ticket artifact: ${r.stderr}`);
}

/** The session commits its worktree and, for an art ticket, checks AC1. */
export async function artifactCommit(t: AnswerTicket) {
	const wt = worktreeOf(t.a.w, "nova", t.sid);
	git(wt, "add", ".");
	git(wt, "commit", "-qm", "the work");
	if (finishTicket(t.a.w, t.id).kind !== "art") return;
	const r = await runnerCli(t.env, [
		"ticket",
		"ac",
		"AC1",
		"--checked",
		"--note",
		"looked at it",
	]);
	assert.equal(r.code, 0, `ticket ac: ${r.stderr}`);
}

export const artifactHandIn = (t: AnswerTicket) =>
	runnerCli(t.env, ["ticket", "status", "review", "--subject", "add the work"]);

/** The owner accepts ticket `id`: merged, pushed and done. */
export async function artifactAccept(t: AnswerTicket, id: number) {
	const { w, d } = t.a;
	await d.accept(finishTicket(w, id));
	await finishDone(w, id);
}

/** An art ticket that is done, `record` having recorded its artifacts. */
export async function artifactDone(
	record: (t: AnswerTicket) => Promise<void>,
): Promise<AnswerTicket> {
	const t = await answerTicket();
	await record(t);
	await artifactCommit(t);
	const r = await artifactHandIn(t);
	assert.equal(r.code, 0, `ticket status review: ${r.stderr}`);
	await artifactAccept(t, t.id);
	return t;
}

/** The page, paired with NOVA, on a done ticket (the list hides its row). */
export async function artifactPage(t: AnswerTicket): Promise<AdminPage> {
	const { w } = t.a;
	const admin = await agentPage(w.http, controlSocket(w.paths.nova), "nova");
	await artifactReload(admin.page, t.id);
	return admin;
}

/** The page loaded anew on ticket `id`, whatever the list's filter hides. */
export async function artifactReload(page: Page, id: number) {
	await page.evaluate((hash) => {
		location.hash = hash;
	}, `#/tickets/FOX-${id}`);
	await page.reload();
	await ticketHead(page, id).waitFor();
}

export const artifactCard = (page: Page) =>
	ticketDetail(page)
		.locator("section.ticket-card")
		.filter({
			has: page.getByRole("heading", { name: "Artifacts", exact: true }),
		});

/** The card shows, with every one of `texts` in it. */
export async function artifactCardSays(page: Page, ...texts: string[]) {
	const card = artifactCard(page);
	await card.waitFor({ timeout: 5000 });
	const text = (await card.textContent()) ?? "";
	for (const s of texts) assert.ok(text.includes(s), `"${s}" in: ${text}`);
	return card;
}

/** How many of the pictures in `scope` are of `color` now. */
export const artifactCount = async (
	page: Page,
	scope: Locator,
	color: ArtifactColor,
) => answerCount(page, await answerShown(scope.locator("img")), color);
