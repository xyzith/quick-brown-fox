/**
 * The Concepts tab (FOX-138) as its e2e tests drive it: every name the tests
 * rely on (API path and fields, CLI commands, labels, selectors) is here and
 * nowhere else. On top of `repo-world.ts` (hub, runner, paired page).
 *
 * Test seam: `createApp` without a concept store keeps concepts in memory,
 * as it does for `daily`; the real hub (`startHub` in hub/src/main.ts) keeps
 * them in hub.db.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import { ownerHeaders } from "./access.ts";
import type { RepoWorld } from "./repo-world.ts";
import { button } from "./tickets-ui.ts";
import { runnerCli, waitFor } from "./util.ts";

/** How long a page step may take (ms). */
export const CONCEPT_STEP = 5_000;

// API

export const CONCEPTS_API = "/admin/api/concepts";

/** A concept in the list: GET CONCEPTS_API → `{concepts}`, newest updated first. */
export interface ConceptRow {
	id: string | number;
	title: string;
	updatedAt: string;
	/** FOX-203: always there, in the list (which has both kinds) and in the doc. */
	archived: boolean;
}
/** GET CONCEPTS_API/:id → `{concept}`; `rev` goes back in PUT (stale → 409). */
export interface ConceptDoc extends ConceptRow {
	text: string;
	rev: number;
}

/** A request to the concepts API of the hub at `http`, as the owner unless `headers`. */
export async function conceptApi(
	http: string,
	method: string,
	path = "",
	body?: unknown,
	headers?: Record<string, string>,
) {
	return fetch(`${http}${CONCEPTS_API}${path}`, {
		method,
		headers: {
			...(headers ?? (await ownerHeaders())),
			"X-Fox": "1",
			"Content-Type": "application/json",
		},
		...(body !== undefined && { body: JSON.stringify(body) }),
	});
}

export async function conceptList(http: string): Promise<ConceptRow[]> {
	const res = await conceptApi(http, "GET");
	assert.equal(res.status, 200, `GET ${CONCEPTS_API}: ${res.status}`);
	return ((await res.json()) as { concepts: ConceptRow[] }).concepts;
}

export async function conceptGet(
	http: string,
	id: ConceptRow["id"],
): Promise<ConceptDoc> {
	const res = await conceptApi(http, "GET", `/${id}`);
	assert.equal(res.status, 200, `GET ${CONCEPTS_API}/${id}: ${res.status}`);
	return ((await res.json()) as { concept: ConceptDoc }).concept;
}

/** POST `{title, text}` → `{concept}`. */
export async function conceptAdd(
	http: string,
	title: string,
	text: string,
): Promise<ConceptDoc> {
	const res = await conceptApi(http, "POST", "", { title, text });
	assert.equal(res.ok, true, `POST ${CONCEPTS_API}: ${res.status}`);
	return ((await res.json()) as { concept: ConceptDoc }).concept;
}

/**
 * FOX-203: POST CONCEPTS_API/:id/archive and /:id/unarchive, no body →
 * `{concept}`. Only `archived` changes (not title, text, rev, updatedAt).
 */
export async function conceptSetArchived(
	http: string,
	id: ConceptRow["id"],
	archived: boolean,
): Promise<ConceptDoc> {
	const path = `/${id}/${archived ? "archive" : "unarchive"}`;
	const res = await conceptApi(http, "POST", path);
	assert.equal(res.status, 200, `POST ${CONCEPTS_API}${path}: ${res.status}`);
	return ((await res.json()) as { concept: ConceptDoc }).concept;
}

// UI

export const conceptsTab = (page: Page) =>
	page.locator("fox-app main > fox-concepts");
export const conceptRows = (page: Page) =>
	conceptsTab(page).locator('a[href^="#/concepts/"]').filter({ visible: true });
export const conceptRow = (page: Page, title: string) =>
	conceptRows(page).filter({ hasText: title });

// The archive (FOX-203). The list has the archived concepts in a native
// <details> under the main list, its <summary> 「Archived (N)」, closed until
// the owner opens it; with none archived it is hidden or not there. The
// detail has the button 「Archive」, or, for an archived concept, 「Unarchive」
// and the text 「Archived」 on its own.

const ROW = 'a[href^="#/concepts/"]';
/** The rows of the main list: those outside the Archived section. */
export const conceptMainRows = (page: Page) =>
	conceptsTab(page).locator(`${ROW}:not(details a)`).filter({ visible: true });
/** The Archived section's rows; none visible while it is closed. */
export const conceptArchivedRows = (page: Page) =>
	conceptsTab(page).locator(`details ${ROW}`).filter({ visible: true });
/** The Archived section's always visible line. */
export const conceptArchivedLine = (page: Page) =>
	conceptsTab(page)
		.locator("details > summary")
		.filter({ hasText: /^\s*Archived\b/, visible: true });
/** The open detail's 「Archived」 marker. */
export const conceptArchivedMark = (page: Page) =>
	conceptsTab(page)
		.getByText("Archived", { exact: true })
		.filter({ visible: true });

/**
 * The Concepts list shows exactly the titles `main`, in order, and an
 * Archived section that counts `archived`; opens the section and checks its
 * titles too, in order. The page stays on the list, the section open.
 */
export async function conceptsAre(
	page: Page,
	main: string[],
	archived: string[],
) {
	const rowsAre = (rows: Locator, titles: string[], what: string) =>
		waitFor(
			async () => {
				const t = await rows.allTextContents();
				return (
					t.length === titles.length && titles.every((x, i) => t[i].includes(x))
				);
			},
			`${what}: ${titles.join(", ") || "none"}`,
			CONCEPT_STEP,
		);
	await openConcepts(page);
	await rowsAre(conceptMainRows(page), main, "the main list");
	const line = conceptArchivedLine(page);
	if (archived.length === 0) {
		await waitFor(
			async () => (await line.count()) === 0,
			"no Archived section",
			CONCEPT_STEP,
		);
		return;
	}
	await line
		.filter({ hasText: `Archived (${archived.length})` })
		.waitFor({ timeout: CONCEPT_STEP });
	if ((await conceptArchivedRows(page).count()) === 0)
		await line.click({ timeout: CONCEPT_STEP });
	await rowsAre(conceptArchivedRows(page), archived, "the Archived section");
}

/** The open detail is of an archived concept, or of one that is not. */
export async function conceptIsArchived(page: Page, archived: boolean) {
	const tab = conceptsTab(page);
	const [there, gone] = archived
		? ["Unarchive", "Archive"]
		: ["Archive", "Unarchive"];
	await button(tab, there).waitFor({ timeout: CONCEPT_STEP });
	assert.equal(await button(tab, gone).filter({ visible: true }).count(), 0);
	assert.equal(await conceptArchivedMark(page).count(), archived ? 1 : 0);
}

/** The open concept's rendered text. */
export const conceptBody = (page: Page) =>
	conceptsTab(page).locator(".md").filter({ visible: true });
export const conceptTitleBox = (page: Page) =>
	conceptsTab(page).getByLabel("Title").filter({ visible: true });
export const conceptTextBox = (page: Page) =>
	conceptsTab(page).getByLabel("Text").filter({ visible: true });
export const conceptToast = (page: Page) =>
	conceptsTab(page).locator("fox-toast .text");
/** What the toast says when a save was of an old version. */
export const CONCEPT_STALE = /already (been )?(updated|changed)/i;

/** Presses the button named `name` in the tab. */
export const conceptPress = (page: Page, name: string) =>
	button(conceptsTab(page), name).click({ timeout: CONCEPT_STEP });

/** The Concepts tab's list, reached by its tab button. */
export async function openConcepts(page: Page) {
	await page
		.locator("nav.tabs")
		.getByRole("button", { name: "Concepts", exact: true })
		.click({ timeout: CONCEPT_STEP });
	await button(conceptsTab(page), "New concept").waitFor({
		timeout: CONCEPT_STEP,
	});
}

/** The open detail's title is `title`. */
export const conceptShown = (page: Page, title: string) =>
	conceptsTab(page)
		.getByRole("heading", { name: title, exact: true })
		.waitFor({ timeout: CONCEPT_STEP });

/** Concept `c`'s detail by its URL. */
export async function openConcept(page: Page, c: ConceptRow) {
	await page.goto(`/admin#/concepts/${c.id}`);
	await conceptShown(page, c.title);
}

export const conceptShows = (scope: Locator, text: string) =>
	scope.filter({ hasText: text }).first().waitFor({ timeout: CONCEPT_STEP });

/** The chat the page switches to; its session id. */
export async function chatOpened(page: Page) {
	await page.waitForURL(/#\/chat\/[^/]+$/, { timeout: CONCEPT_STEP });
	return decodeURIComponent(new URL(page.url()).hash.slice("#/chat/".length));
}

/** What claude got in session `sid`: its init line and first user message. */
export async function conceptSession(w: RepoWorld, sid: string) {
	const find = (type: string) =>
		waitFor(
			async () =>
				(
					await readFile(
						join(w.paths.stateDir, "sessions", sid, "out.jsonl"),
						"utf8",
					).catch(() => "")
				)
					.split("\n")
					.slice(0, -1)
					.map((l) => JSON.parse(l) as Record<string, unknown>)
					.find((l) => l.type === type),
			`first ${type} line of ${sid}`,
			CONCEPT_STEP,
		);
	const init = (await find("system")) as unknown as {
		argv: string[];
		cwd: string;
		foxEnv: Record<string, string>;
	};
	const user = (await find("user")) as unknown as {
		message: { content: string | { text?: string }[] };
	};
	const { content } = user.message;
	return {
		sid,
		argv: init.argv,
		cwd: init.cwd,
		env: init.foxEnv,
		first:
			typeof content === "string"
				? content
				: content.map((c) => c.text ?? "").join(""),
	};
}

/** Detail of `c` → Discuss, `message`, Start discussion → the new session. */
export async function discussConcept(
	w: RepoWorld,
	page: Page,
	c: ConceptRow,
	message: string,
) {
	await openConcept(page, c);
	await conceptPress(page, "Discuss");
	await conceptsTab(page)
		.getByLabel("Message")
		.fill(message, { timeout: CONCEPT_STEP });
	await conceptPress(page, "Start discussion");
	return conceptSession(w, await chatOpened(page));
}

/** Concepts list → New concept, `idea`, to be sent by the returned Start discussion. */
export async function newConcept(page: Page, idea: string) {
	await openConcepts(page);
	await conceptPress(page, "New concept");
	const box = conceptsTab(page).getByRole("textbox", { name: "Idea" });
	await box.fill(idea, { timeout: CONCEPT_STEP });
	return () => conceptPress(page, "Start discussion");
}

/** `newConcept`, sent → the new session. */
export async function discussIdea(w: RepoWorld, page: Page, idea: string) {
	const start = await newConcept(page, idea);
	await start();
	return conceptSession(w, await chatOpened(page));
}

/** Start planning's box for what the owner wants this time (FOX-235). */
export const planWishBox = (page: Page) =>
	conceptsTab(page)
		.locator("fox-form")
		.filter({
			has: page.getByRole("button", { name: "Start planning", exact: true }),
		})
		.getByRole("textbox", { name: /this time|do (now|next|first)|focus/i });

/**
 * Detail of `c` → repo `repo`, Start planning → the new session. `wish` goes
 * in its box; "" = the box is there and blank by itself.
 */
export async function planConcept(
	w: RepoWorld,
	page: Page,
	c: ConceptRow,
	repo: string,
	wish?: string,
) {
	await openConcept(page, c);
	await conceptsTab(page)
		.getByLabel("Repo")
		.selectOption(repo, { timeout: CONCEPT_STEP });
	if (wish !== undefined) {
		const box = planWishBox(page);
		await box.waitFor({ timeout: CONCEPT_STEP });
		if (wish) await box.fill(wish, { timeout: CONCEPT_STEP });
		else assert.equal(await box.inputValue(), "", "blank by itself");
	}
	await conceptPress(page, "Start planning");
	return conceptSession(w, await chatOpened(page));
}

/** Detail → the link back to its discussion; the session id it opens. */
export async function openConceptChat(page: Page) {
	await conceptsTab(page)
		.getByRole("link", { name: "Open chat", exact: true })
		.click({ timeout: CONCEPT_STEP });
	return chatOpened(page);
}

// CLI (a discussion session's own env); the text goes in on stdin

/** `concept create --title T --text - [--goal G]…`: the first version. */
export const conceptCliCreate = (
	env: Record<string, string>,
	title: string,
	text: string,
	goals: string[] = [],
) =>
	runnerCli(
		env,
		[
			...["concept", "create", "--title", title, "--text", "-"],
			...goals.flatMap((g) => ["--goal", g]),
		],
		text,
	);

/** `concept update [ID] [--title T] --text -`: the session's own without ID. */
export const conceptCliUpdate = (
	env: Record<string, string>,
	text: string,
	o: { id?: ConceptRow["id"]; title?: string } = {},
) =>
	runnerCli(
		env,
		[
			"concept",
			"update",
			...(o.id === undefined ? [] : [String(o.id)]),
			...(o.title ? ["--title", o.title] : []),
			"--text",
			"-",
		],
		text,
	);
