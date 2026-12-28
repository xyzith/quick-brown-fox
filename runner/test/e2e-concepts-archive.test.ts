/**
 * FOX-203: a concept goes to the Archived section by Archive in its detail
 * (Start planning leaves it, FOX-215); only Unarchive brings it back.
 * The page is headless Chromium, claude is fake, each browser test has its
 * own hub (hub.db file) and runner (`fixtures/repo-world.ts`). Every assumed
 * name is in `fixtures/concepts.ts`.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, afterEach, before, describe, test } from "node:test";
import { jwt, ownerHeaders } from "./fixtures/access.ts";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	CONCEPT_STEP,
	conceptAdd,
	conceptApi,
	conceptArchivedLine,
	conceptArchivedRows,
	conceptBody,
	conceptCliUpdate,
	conceptGet,
	conceptIsArchived,
	conceptList,
	conceptPress,
	conceptSetArchived,
	conceptShown,
	conceptShows,
	conceptsAre,
	conceptsTab,
	conceptTextBox,
	conceptTitleBox,
	conceptToast,
	discussConcept,
	openConcept,
	openConcepts,
	planConcept,
} from "./fixtures/concepts.ts";
import { startHub } from "./fixtures/hub.ts";
import {
	CREATE_STEP,
	emptyRemote,
	planNewRepo,
	pressPlanNewRepo,
} from "./fixtures/repo-create.ts";
import {
	repoAdded,
	repoPage,
	repoReboot,
	repoRunner,
	repoSetup,
	repoTeardown,
	repoWorld,
} from "./fixtures/repo-world.ts";
import { sleep } from "./fixtures/util.ts";

const APP = { name: "demo-app", path: "work/demo-app" };
const TEXT = "# Watering\n\nopening line\n\n- a sensor per bed\n\nclosing line";

before(async () => {
	await repoSetup("fox-e2e-concepts-archive-", { web: true });
});
afterEach(repoTeardown);
after(async () => {
	await closeBrowser();
});

/**
 * One listed repo with a clone, a runner, a paired page, and two concepts:
 * 「Garden」 (older) and 「Kitchen」 (newer, so first in the main list).
 */
async function archiveWorld() {
	const w = await repoWorld({ clone: [APP.path] });
	await repoAdded(w, { ...APP, url: w.up });
	await repoRunner(w);
	const garden = await conceptAdd(w.http, "Garden", TEXT);
	await sleep(20);
	const kitchen = await conceptAdd(w.http, "Kitchen", "new shelves");
	return { w, http: w.http, garden, kitchen, page: await repoPage(w) };
}

const newRepo = (url: string) => ({
	name: "fresh-app",
	url,
	path: "work/fresh-app",
});

describe("archived concepts (FOX-203)", () => {
	test("Archive: the concept leaves the main list for the closed Archived section, which counts it; the other concept stays, after a reload too; its text and update time are the same [FOX-203 AC1]", async () => {
		const { http, garden, kitchen, page } = await archiveWorld();
		await conceptsAre(page, ["Kitchen", "Garden"], []);
		await openConcept(page, garden);
		await conceptPress(page, "Archive");
		await conceptIsArchived(page, true);
		const closedThenOpened = async () => {
			await openConcepts(page);
			await conceptArchivedLine(page).waitFor({ timeout: CONCEPT_STEP });
			assert.equal(await conceptArchivedRows(page).count(), 0, "closed");
			await conceptsAre(page, ["Kitchen"], ["Garden"]);
		};
		await closedThenOpened();
		await page.reload();
		await closedThenOpened();
		assert.deepEqual(await conceptGet(http, garden.id), {
			...garden,
			archived: true,
		});
		assert.deepEqual(await conceptGet(http, kitchen.id), kitchen);
	});

	test("Start planning on New repo…: the repo is made and its planner open; the concept stays in the main list, not archived (FOX-215) [FOX-203 AC2]", async () => {
		const { w, http, garden, page } = await archiveWorld();
		const url = emptyRemote(w.dir, "fresh-app");
		await planNewRepo(w, page, garden, newRepo(url));
		await conceptsAre(page, ["Kitchen", "Garden"], []);
		assert.deepEqual(await conceptGet(http, garden.id), garden);
	});

	for (const [what, fail] of [
		[
			"on a listed repo with the runner offline",
			async ({ w, page, garden }) => {
				await openConcept(page, garden);
				await w.runner?.stop();
				w.runner = undefined;
				await conceptsTab(page)
					.getByLabel("Repo")
					.selectOption(APP.name, { timeout: CONCEPT_STEP });
				await conceptPress(page, "Start planning");
			},
		],
		[
			"on New repo… whose push fails",
			({ w, page, garden }) =>
				pressPlanNewRepo(page, garden, newRepo(join(w.dir, "missing.git"))),
		],
	] as [
		string,
		(x: Awaited<ReturnType<typeof archiveWorld>>) => Promise<void>,
	][])
		test(`Start planning fails, ${what}: the page says why, no chat opens, the concept is not archived and stays in the main list [FOX-203 AC3]`, async () => {
			const x = await archiveWorld();
			await fail(x);
			await conceptToast(x.page)
				.filter({ hasText: /\S/, visible: true })
				.first()
				.waitFor({ timeout: CREATE_STEP });
			assert.doesNotMatch(x.page.url(), /#\/chat\//, "no chat opened");
			await conceptIsArchived(x.page, false);
			await conceptsAre(x.page, ["Kitchen", "Garden"], []);
			assert.deepEqual(await conceptGet(x.http, x.garden.id), x.garden);
		});

	test("an archived concept opened from the Archived section shows its title and full text, marked Archived; one that is not has no mark [FOX-203 AC4]", async () => {
		const { http, garden, kitchen, page } = await archiveWorld();
		await conceptSetArchived(http, garden.id, true);
		await conceptsAre(page, ["Kitchen"], ["Garden"]);
		await conceptArchivedRows(page).click({ timeout: CONCEPT_STEP });
		await conceptShown(page, "Garden");
		const body = conceptBody(page);
		await body
			.getByRole("heading", { name: "Watering", exact: true })
			.waitFor({ timeout: CONCEPT_STEP });
		for (const part of ["opening line", "a sensor per bed", "closing line"])
			await conceptShows(body, part);
		await conceptIsArchived(page, true);
		await openConcept(page, kitchen);
		await conceptIsArchived(page, false);
	});

	test("Unarchive: the concept is back at its old place in the main list with the title, text and update time it had, after a reload too [FOX-203 AC5]", async () => {
		const { http, garden, page } = await archiveWorld();
		await conceptSetArchived(http, garden.id, true);
		await conceptsAre(page, ["Kitchen"], ["Garden"]);
		await conceptArchivedRows(page).click({ timeout: CONCEPT_STEP });
		await conceptShown(page, "Garden");
		await conceptPress(page, "Unarchive");
		await conceptIsArchived(page, false);
		await conceptsAre(page, ["Kitchen", "Garden"], []);
		await page.reload();
		await conceptsAre(page, ["Kitchen", "Garden"], []);
		assert.deepEqual(await conceptGet(http, garden.id), garden);
	});

	test("Archive in the detail: one press moves the concept to the Archived section, no planning [FOX-203 AC6]", async () => {
		const { http, garden, page } = await archiveWorld();
		await openConcept(page, garden);
		await conceptPress(page, "Archive");
		await conceptIsArchived(page, true);
		assert.doesNotMatch(page.url(), /#\/chat\//, "no chat opened");
		await conceptsAre(page, ["Kitchen"], ["Garden"]);
		await page.reload();
		await conceptsAre(page, ["Kitchen"], ["Garden"]);
		assert.deepEqual(await conceptGet(http, garden.id), {
			...garden,
			archived: true,
		});
	});

	test("an archived concept can be edited, updated by its discussion and planned again, and stays archived through each [FOX-203 AC7]", async () => {
		const { w, http, garden, page } = await archiveWorld();
		await conceptSetArchived(http, garden.id, true);

		await openConcept(page, garden);
		await conceptPress(page, "Edit");
		await conceptTitleBox(page).fill("Greenhouse", { timeout: CONCEPT_STEP });
		await conceptTextBox(page).fill("edited text", { timeout: CONCEPT_STEP });
		await conceptPress(page, "Save");
		await conceptShown(page, "Greenhouse");
		await conceptShows(conceptBody(page), "edited text");
		await conceptIsArchived(page, true);
		await conceptsAre(page, ["Kitchen"], ["Greenhouse"]);

		const edited = await conceptGet(http, garden.id);
		const talk = await discussConcept(w, page, edited, "one more idea");
		assert.ok(talk.first.includes("edited text"), talk.first);
		const cli = await conceptCliUpdate(talk.env, "text by the session");
		assert.equal(cli.code, 0, cli.stderr);
		await openConcept(page, edited);
		await conceptShows(conceptBody(page), "text by the session");
		await conceptIsArchived(page, true);
		await conceptsAre(page, ["Kitchen"], ["Greenhouse"]);

		const plan = await planConcept(w, page, edited, APP.name);
		assert.ok(plan.first.includes("text by the session"), plan.first);
		await conceptsAre(page, ["Kitchen"], ["Greenhouse"]);
		await openConcept(page, edited);
		await conceptIsArchived(page, true);
	});

	test("a hub.db from before the archive: every concept is in the main list, unchanged; one can be archived and is still so after a hub restart [FOX-203 AC8]", async () => {
		const old = [
			{ id: 2, title: "Old one", text: "# One\n\nfirst", rev: 3, day: "01" },
			{ id: 5, title: "Old two", text: "second", rev: 1, day: "02" },
		].map(({ day, ...c }) => ({
			...c,
			updatedAt: `2026-11-${day}T08:00:00.000Z`,
		}));
		const w = await repoWorld({
			// Runs the hub's migrations too, as the real hub does at start.
			importJson: [],
			oldDb: async (path) => {
				const db = new DatabaseSync(path);
				// The table as FOX-138 made it.
				db.exec(`
					CREATE TABLE concepts (
						id INTEGER PRIMARY KEY AUTOINCREMENT,
						title TEXT NOT NULL,
						text TEXT NOT NULL,
						rev INTEGER NOT NULL,
						updated_at TEXT NOT NULL,
						session TEXT
					);
				`);
				for (const c of old)
					db.prepare("INSERT INTO concepts VALUES (?, ?, ?, ?, ?, NULL)").run(
						c.id,
						c.title,
						c.text,
						c.rev,
						c.updatedAt,
					);
				db.close();
			},
		});
		await repoRunner(w);
		const page = await repoPage(w);
		await conceptsAre(page, ["Old two", "Old one"], []);
		for (const c of old)
			assert.deepEqual(await conceptGet(w.http, c.id), {
				...c,
				archived: false,
				goals: [],
				refs: [],
			});
		await openConcept(page, { ...old[0], archived: false });
		await conceptShows(conceptBody(page), "first");
		await conceptPress(page, "Archive");
		await conceptIsArchived(page, true);
		await repoReboot(w);
		await page.reload();
		await conceptsAre(page, ["Old two"], ["Old one"]);
	});
});

describe("archive API access (FOX-203)", () => {
	const bearer = (token: string) => ({ "Cf-Access-Jwt-Assertion": token });
	const CALLERS: [string, () => Promise<Record<string, string>>][] = [
		["no credentials", async () => ({})],
		["a made-up token", async () => bearer("not.a.jwt")],
		["an expired owner token", async () => ownerHeaders(-3600)],
		[
			"somebody not listed",
			async () => bearer(await jwt({ email: "else@example.com" }, "aud-admin")),
		],
		[
			"a runner's token",
			async () =>
				bearer(await jwt({ common_name: "runner.access" }, "aud-runner")),
		],
	];

	for (const [who, headers] of CALLERS)
		test(`archive and unarchive as ${who}: refused, neither concept changes; the owner may [FOX-203 AC9]`, async (t) => {
			const hub = await startHub({});
			t.after(() => {
				hub.made.close();
				hub.server.close();
			});
			const { http } = hub;
			const active = await conceptAdd(http, "Active", "in the list");
			const { id } = await conceptAdd(http, "Put away", "archived");
			const away = await conceptSetArchived(http, id, true);
			for (const path of [`/${active.id}/archive`, `/${id}/unarchive`]) {
				const res = await conceptApi(
					http,
					"POST",
					path,
					undefined,
					await headers(),
				);
				assert.ok([401, 403].includes(res.status), `${path}: ${res.status}`);
			}
			assert.deepEqual(await conceptGet(http, active.id), active);
			assert.deepEqual(await conceptGet(http, id), away);
			assert.deepEqual(
				(await conceptList(http)).map((c) => [c.title, c.archived]).sort(),
				[
					["Active", false],
					["Put away", true],
				],
			);
			// The owner may: the refusals above are about who asks.
			await conceptSetArchived(http, active.id, true);
			await conceptSetArchived(http, id, false);
		});
});
