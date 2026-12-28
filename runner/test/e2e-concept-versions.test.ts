/**
 * FOX-235: every save of a concept's text keeps the version before it, which
 * the owner can open on the concept's page.
 * The page is headless Chromium, claude is fake, each test has its own hub
 * and runner (`fixtures/repo-world.ts`). Every assumed name is in
 * `fixtures/concept-stages.ts`.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import { cliOk, GOAL_REPO, goalWorld } from "./fixtures/concept-goals.ts";
import {
	ownerSaves,
	type Version,
	version,
	versionsAre,
} from "./fixtures/concept-stages.ts";
import {
	conceptAdd,
	conceptBody,
	conceptCliUpdate,
	conceptGet,
	conceptShown,
	conceptShows,
	discussConcept,
	openConcept,
	planConcept,
} from "./fixtures/concepts.ts";
import { repoSetup, repoTeardown } from "./fixtures/repo-world.ts";

before(async () => {
	await repoSetup("fox-e2e-concept-versions-", { web: true });
});
afterEach(repoTeardown);
after(async () => {
	await closeBrowser();
});

const FIRST = version("Garden", "First");
const SECOND = version("Orchard", "Second");
const THIRD = version("Meadow", "Third");
const FOURTH = version("Forest", "Fourth");

type World = Awaited<ReturnType<typeof goalWorld>>;

/** Who can save a new version; each starts from the stored concept. */
const WRITERS: Record<
	string,
	(o: World, id: number | string, v: Version) => Promise<void>
> = {
	"a discussion": async ({ w, http, page }, id, v) => {
		const c = await conceptGet(http, id);
		const s = await discussConcept(w, page, c, "improve it");
		cliOk(await conceptCliUpdate(s.env, v.text, { title: v.title }));
	},
	"a planner": async ({ w, http, page }, id, v) => {
		const c = await conceptGet(http, id);
		const s = await planConcept(w, page, c, GOAL_REPO.name);
		cliOk(await conceptCliUpdate(s.env, v.text, { title: v.title }));
	},
	"the owner's Edit": async ({ http, page }, id, v) => {
		await openConcept(page, await conceptGet(http, id));
		await ownerSaves(page, v.title, v.text);
	},
};

/** The page of concept `id`, loaded anew, shows `v` as the current version. */
async function currentIs(
	{ http, page }: World,
	id: number | string,
	v: Version,
) {
	const c = await conceptGet(http, id);
	assert.equal(c.title, v.title);
	await openConcept(page, c);
	await page.reload();
	await conceptShown(page, v.title);
	await conceptShows(conceptBody(page), v.lines[3]);
}

describe("a concept's earlier versions (FOX-235)", () => {
	for (const [who, save] of Object.entries(WRITERS))
		test(`${who} updates the text: the concept's page opens the version before, with its title and full text [FOX-235 AC5]`, async () => {
			const o = await goalWorld();
			const { id } = await conceptAdd(o.http, FIRST.title, FIRST.text);
			await save(o, id, SECOND);
			await currentIs(o, id, SECOND);
			await versionsAre(o.page, [FIRST]);
		});

	test("saved by a discussion, a planner and the owner in turn: every earlier version is kept and can be opened, newest first [FOX-235 AC5]", async () => {
		const o = await goalWorld();
		const { id } = await conceptAdd(o.http, FIRST.title, FIRST.text);
		await WRITERS["a discussion"](o, id, SECOND);
		await WRITERS["a planner"](o, id, THIRD);
		await WRITERS["the owner's Edit"](o, id, FOURTH);
		await currentIs(o, id, FOURTH);
		await versionsAre(o.page, [THIRD, SECOND, FIRST]);
	});

	test("an earlier version with a very long code line: only that code scrolls sideways, the rest keeps the page's width [FOX-235 AC5]", async () => {
		const o = await goalWorld();
		const code = "w".repeat(3000);
		const old = {
			title: "Wide",
			text: `opening line\n\n\`\`\`\n${code}\n\`\`\``,
			lines: ["opening line"],
		};
		const { id } = await conceptAdd(o.http, old.title, old.text);
		await WRITERS["the owner's Edit"](o, id, SECOND);
		await currentIs(o, id, SECOND);
		await versionsAre(o.page, [old]);
		const wide = await o.page
			.getByText("opening line", { exact: true })
			.evaluate((e) => e.getBoundingClientRect().width > window.innerWidth);
		assert.equal(wide, false);
	});
});
