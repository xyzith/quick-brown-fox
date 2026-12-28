/**
 * Concept goals and the tickets linked to a concept (FOX-215) as the e2e
 * tests drive them: every name the tests rely on (labels, selectors, CLI
 * flags, JSON fields) is here and nowhere else. On top of `concepts.ts`.
 *
 * The page: a concept's detail has a list labelled 「Goals」, one item per
 * goal with its id, its text, a checkbox (ticked = done; those are listed
 * under a closed 「Done (N)」, FOX-235) and the buttons
 * 「Edit G1」 and 「Delete G1」 (one press); under it the box 「New goal」 with
 * 「Add goal」. Edit turns the text into the box 「Goal text」 with 「Save
 * goal」. A list labelled 「Tickets」 has the tickets linked to the concept.
 *
 * The CLI: `concept show [ID]` prints the concept with `goals: [{id, text,
 * done}]`; `concept create … --goal TEXT` (repeatable); `concept goal add
 * TEXT | edit G1 TEXT | delete G1 | check G1 | uncheck G1`, `--concept ID`
 * naming another concept than the session's; `ticket draft create|update
 * --goal G1` (repeatable, `none` clears) in a planner opened from a concept.
 */
import assert from "node:assert/strict";
import type { Page } from "playwright";
import type { DeviceClient } from "../../src/devtools/device.ts";
import {
	CONCEPT_STEP,
	CONCEPTS_API,
	type ConceptDoc,
	type ConceptRow,
	conceptAdd,
	conceptPress,
	conceptsTab,
	openConcept,
} from "./concepts.ts";
import { repoAdded, repoPage, repoRunner, repoWorld } from "./repo-world.ts";
import { button, ticketDetail } from "./tickets-ui.ts";
import { type RunResult, runnerCli, waitFor } from "./util.ts";

/** The listed repo of `goalWorld`, cloned under the runner's home. */
export const GOAL_REPO = { name: "demo-app", path: "work/demo-app" };

export interface Goal {
	id: string;
	text: string;
	done: boolean;
}

/** One listed repo with a clone, a runner, a paired page. */
export async function goalWorld() {
	const w = await repoWorld({ clone: [GOAL_REPO.path] });
	await repoAdded(w, { ...GOAL_REPO, url: w.up });
	await repoRunner(w);
	return { w, http: w.http, page: await repoPage(w) };
}

// The page

/** The open goals' rows, then the done ones', shown or folded away. */
const goalRows = (page: Page) =>
	conceptsTab(page).locator(
		'ul[aria-label="Goals"] > li, ul[aria-label="Done goals"] > li',
	);
const goalRow = (page: Page, id: string) =>
	goalRows(page).filter({ hasText: new RegExp(`${id}(?!\\d)`) });

/** The open detail has exactly `goals`: the open ones in order, then the done. */
export async function goalsAre(page: Page, goals: Goal[]) {
	const want = [...goals].sort((a, b) => Number(a.done) - Number(b.done));
	const wanted = JSON.stringify(want);
	let seen = "";
	await waitFor(
		async () => {
			const rows = await goalRows(page).all();
			const shown = await Promise.all(
				rows.map(async (r, i) => {
					const text = await r.textContent({ timeout: CONCEPT_STEP });
					const words = want[i]?.text;
					return {
						id: /G\d+/.exec(text ?? "")?.[0] ?? "",
						text: words !== undefined && text?.includes(words) ? words : text,
						done: await r
							.locator("input[type=checkbox]")
							.isChecked({ timeout: CONCEPT_STEP }),
					};
				}),
				// A row redrawn meanwhile: look again.
			).catch((e: Error) => e.message);
			seen = JSON.stringify(shown);
			return seen === wanted;
		},
		`the goals ${wanted}`,
		CONCEPT_STEP,
	).catch((e: Error) => {
		throw new Error(`${e.message}; the page shows ${seen}`);
	});
}

/** Runs `act`, which changes the concept, and waits until the hub took it. */
async function stored(page: Page, act: () => Promise<void>) {
	const [res] = await Promise.all([
		page.waitForResponse(
			(r) =>
				r.url().includes(`${CONCEPTS_API}/`) && r.request().method() !== "GET",
			{ timeout: CONCEPT_STEP },
		),
		act(),
	]);
	assert.ok(
		res.ok(),
		`${res.request().method()} ${res.url()}: ${res.status()}`,
	);
}

export async function goalAdd(page: Page, text: string) {
	await conceptsTab(page)
		.getByLabel("New goal")
		.fill(text, { timeout: CONCEPT_STEP });
	await stored(page, () => conceptPress(page, "Add goal"));
}

export async function goalEdit(page: Page, id: string, text: string) {
	await conceptPress(page, `Edit ${id}`);
	await conceptsTab(page)
		.getByLabel("Goal text")
		.filter({ visible: true })
		.fill(text, { timeout: CONCEPT_STEP });
	await stored(page, () => conceptPress(page, "Save goal"));
}

export const goalDelete = (page: Page, id: string) =>
	stored(page, () => conceptPress(page, `Delete ${id}`));

/** The Goals part's 「Done (N)」 line, with any count unless `n`. */
export const doneLine = (page: Page, n?: number) =>
	conceptsTab(page)
		.locator("summary, button")
		.filter({
			hasText: new RegExp(`^\\s*Done \\(${n ?? "\\d+"}\\)\\s*$`),
			visible: true,
		});

/** Ticks goal `id`, or takes the tick away. */
export async function goalTick(page: Page, id: string) {
	const row = goalRow(page, id);
	if (!(await row.isVisible()))
		await doneLine(page).click({ timeout: CONCEPT_STEP });
	await stored(page, () =>
		row.getByRole("checkbox").click({ timeout: CONCEPT_STEP }),
	);
}

/** A stored concept with `goals` (G1, G2, …, none done), its detail open. */
export async function conceptWithGoals(
	page: Page,
	http: string,
	title: string,
	text: string,
	goals: string[],
): Promise<ConceptDoc> {
	const c = await conceptAdd(http, title, text);
	await openConcept(page, c);
	for (const g of goals) await goalAdd(page, g);
	await goalsAre(
		page,
		goals.map((g, i) => ({ id: `G${i + 1}`, text: g, done: false })),
	);
	return c;
}

/** The open concept lists ticket `id` with its title and status; its link. */
export async function conceptTicket(
	page: Page,
	id: number,
	title: string,
	status: string,
) {
	const row = conceptsTab(page)
		.getByRole("list", { name: "Tickets", exact: true })
		.getByRole("listitem")
		.filter({ hasText: new RegExp(`FOX-${id}(?!\\d)`) })
		.filter({ hasText: title })
		.filter({ hasText: status });
	await row.waitFor({ timeout: CONCEPT_STEP });
	return row.getByRole("link").first();
}

/** The open ticket's detail links to concept `c`, by its title. */
export const ticketConceptLink = (page: Page, c: ConceptRow) =>
	ticketDetail(page)
		.locator(`a[href="#/concepts/${c.id}"]`)
		.filter({ hasText: c.title });

/** All the text of the open ticket's detail. */
export const ticketText = async (page: Page) =>
	(await ticketDetail(page).textContent({ timeout: CONCEPT_STEP })) ?? "";

// The CLI (a session's own env)

type Env = Record<string, string>;

export const cliOk = (r: RunResult) => {
	assert.equal(r.code, 0, r.stderr || r.stdout);
	return r;
};

/** `concept show [ID]`, which must work: its text and goals. */
export async function cliShow(env: Env, id?: ConceptRow["id"]) {
	const r = cliOk(
		await runnerCli(env, [
			"concept",
			"show",
			...(id === undefined ? [] : [String(id)]),
		]),
	);
	const c = JSON.parse(r.stdout) as {
		title: string;
		text: string;
		goals: Goal[];
	};
	return { title: c.title, text: c.text, goals: c.goals };
}

/** `concept goal …`; `concept`: on that one, not the session's own. */
export const cliGoal = (env: Env, args: string[], concept?: ConceptRow["id"]) =>
	runnerCli(env, [
		...["concept", "goal", ...args],
		...(concept === undefined ? [] : ["--concept", String(concept)]),
	]);

/** `ticket draft create` on GOAL_REPO that lists `goals` and `refs`. */
export const cliDraft = (
	env: Env,
	title: string,
	goals: string[],
	refs: string[] = [],
) =>
	runnerCli(env, [
		...["ticket", "draft", "create", "--title", title],
		...["--repo", GOAL_REPO.name, "--weight", "light"],
		...["--story", "As the owner I want this built."],
		...["--criterion", "Given it is built, When I look, Then it works"],
		...goals.flatMap((g) => ["--goal", g]),
		...refs.flatMap((r) => ["--ref", r]),
	]);

export const cliDraftId = (r: RunResult) =>
	(JSON.parse(cliOk(r).stdout) as { id: number }).id;

/** `ticket draft update` that only replaces the goals, or the refs. */
export const cliDraftGoals = (
	env: Env,
	id: number,
	goals: string[],
	refs: string[] = [],
) =>
	runnerCli(env, [
		...["ticket", "draft", "update", `FOX-${id}`],
		...goals.flatMap((g) => ["--goal", g]),
		...refs.flatMap((r) => ["--ref", r]),
	]);

/** An ordinary planner on GOAL_REPO, opened from no concept; its id. */
export async function plainPlanner(d: DeviceClient) {
	await waitFor(() => d.isOnline("nova"), "device sees the runner");
	const { sessionId } = await d.request<
		{ sessionId: string },
		"session.create"
	>("session.create", {
		cwd: GOAL_REPO.path,
		prompt: "Plan a shed",
		planner: true,
	});
	return sessionId;
}

/** The page's button `name` in the Concepts tab, shown now. */
export const conceptButton = (page: Page, name: string) =>
	button(conceptsTab(page), name).filter({ visible: true });
