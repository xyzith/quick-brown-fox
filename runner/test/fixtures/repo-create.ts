/**
 * FOX-182 as its e2e tests drive it: 「Create empty repo」 in the Repos tab
 * and 「New repo…」 in a concept's Start planning form. Every name the tests
 * rely on (labels, button and option texts, selectors, the refusal text)
 * is here and nowhere else. "A GitHub empty repo" is a local bare repo
 * with no commits; "a repo that already has commits" a bare repo with one.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Locator, Page } from "playwright";
import {
	CONCEPT_STEP,
	type ConceptRow,
	chatOpened,
	conceptPress,
	conceptSession,
	conceptsTab,
	openConcept,
} from "./concepts.ts";
import type { RepoWorld } from "./repo-world.ts";
import { button } from "./tickets-ui.ts";
import { git } from "./util.ts";

/** How long a creation (git init, commit, push) may take (ms). */
export const CREATE_STEP = 20_000;

/** The Repos tab's button that opens the form. */
export const CREATE_OPEN = "Create empty repo";
/** The form's submit button. */
export const CREATE_SUBMIT = "Create";
/** The Start planning form's Repo option for a new repo. */
export const NEW_REPO_OPTION = "New repo…";
/** What a refusal of a remote that has commits says (AC3). */
export const CREATE_HAS_COMMITS = /already has commits|not empty/i;

export interface NewRepo {
	name: string;
	url: string;
	path: string;
}

// Remotes

/** A bare repo with no commits at `<dir>/<name>.git`; its URL. */
export function emptyRemote(dir: string, name: string) {
	const url = join(dir, `${name}.git`);
	execFileSync("git", ["init", "-q", "--bare", "-b", "main", url]);
	return url;
}

/** A bare repo with one commit on main at `<dir>/<name>.git`; its URL. */
export async function usedRemote(dir: string, name: string) {
	const work = join(dir, `seed-${name}`);
	await mkdir(work, { recursive: true });
	git(work, "init", "-q", "-b", "main");
	await writeFile(join(work, "old.txt"), "old\n");
	git(work, "add", ".");
	git(work, "commit", "-qm", "old");
	const url = join(dir, `${name}.git`);
	execFileSync("git", ["clone", "-q", "--bare", work, url]);
	return url;
}

/** Every ref of the bare repo at `url` with its commit, one per line. */
export const remoteRefs = (url: string) => git(url, "show-ref");

/**
 * The bare repo at `url` holds what a creation pushes: main with exactly
 * one commit, only README.md, which names the repo. Returns main's commit.
 */
export function assertInitialMain(url: string, name: string) {
	assert.equal(git(url, "rev-list", "--count", "main"), "1", "one commit");
	assert.deepEqual(
		git(url, "ls-tree", "-r", "--name-only", "main").split("\n"),
		["README.md"],
	);
	const readme = git(url, "show", "main:README.md");
	assert.ok(readme.includes(name), `README.md names ${name}: ${readme}`);
	return git(url, "rev-parse", "main");
}

/**
 * The creating runner's clone at `<home>/<path>`: remote fox-sync = the
 * URL, branch main checked out at fox-sync's main.
 */
export function assertCreatedClone(home: string, r: NewRepo) {
	const dir = join(home, r.path);
	assert.equal(git(dir, "remote"), "fox-sync");
	assert.equal(git(dir, "remote", "get-url", "fox-sync"), r.url);
	assert.equal(git(dir, "branch", "--show-current"), "main");
	assert.equal(git(dir, "rev-parse", "HEAD"), git(r.url, "rev-parse", "main"));
	return dir;
}

// Repos tab

export const reposTab = (page: Page) =>
	page.locator("fox-app main > fox-repos");
export const reposToast = (page: Page) =>
	page.locator("fox-repos fox-toast .text");
/** A repo's row in the Repos list. */
export const reposRow = (page: Page, name: string) =>
	page.locator("fox-app main").locator(`[data-repo="${name}"]`);

/** The visible box labelled `label` in `scope` (the Add repo form has the same labels). */
const box = (scope: Locator, label: string) =>
	scope.getByLabel(label, { exact: true }).filter({ visible: true });

/** Fills Name, Git URL and Path of the visible form in `scope`. */
async function fillNewRepo(scope: Locator, r: NewRepo) {
	await box(scope, "Name").fill(r.name, { timeout: CONCEPT_STEP });
	await box(scope, "Git URL").fill(r.url, { timeout: CONCEPT_STEP });
	await box(scope, "Path").fill(r.path, { timeout: CONCEPT_STEP });
}

/** Repos tab → Create empty repo, Name, Git URL, Path → Create. */
export async function createEmptyRepo(page: Page, r: NewRepo) {
	await page
		.locator("nav.tabs")
		.getByRole("button", { name: "Repos", exact: true })
		.click({ timeout: CONCEPT_STEP });
	const tab = reposTab(page);
	await button(tab, CREATE_OPEN).click({ timeout: CONCEPT_STEP });
	await fillNewRepo(tab, r);
	await button(tab, CREATE_SUBMIT).click({ timeout: CONCEPT_STEP });
}

/** The Repos tab's toast shows a non-empty text (matching `re` if given); the text. */
export async function reposToastSays(page: Page, re = /\S/) {
	const t = reposToast(page).filter({ hasText: re, visible: true });
	await t.first().waitFor({ timeout: CREATE_STEP });
	return (await t.first().textContent()) ?? "";
}

// Concepts tab

/** Detail of `c` → Repo 「New repo…」, Name, Git URL, Path → Start planning. */
export async function pressPlanNewRepo(page: Page, c: ConceptRow, r: NewRepo) {
	await openConcept(page, c);
	const tab = conceptsTab(page);
	await tab
		.getByLabel("Repo")
		.selectOption({ label: NEW_REPO_OPTION }, { timeout: CONCEPT_STEP });
	await fillNewRepo(tab, r);
	await conceptPress(page, "Start planning");
}

/** pressPlanNewRepo, then the planner it opens (what claude got). */
export async function planNewRepo(
	w: RepoWorld,
	page: Page,
	c: ConceptRow,
	r: NewRepo,
) {
	await pressPlanNewRepo(page, c, r);
	await page.waitForURL(/#\/chat\/[^/]+$/, { timeout: CREATE_STEP });
	return conceptSession(w, await chatOpened(page));
}

/** The values after `flag` in `argv`, up to the next flag; [] without it. */
export function argValues(argv: string[], flag: string) {
	const at = argv.indexOf(flag);
	if (at === -1) return [];
	const rest = argv.slice(at + 1);
	const end = rest.findIndex((a) => a.startsWith("--"));
	return end === -1 ? rest : rest.slice(0, end);
}
