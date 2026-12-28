/**
 * FOX-272: what a discussion and a concept's planner are told of refs, read and
 * may change.
 * The page is headless Chromium, claude is fake, each test has its own hub
 * and runner (`fixtures/repo-world.ts`). Every assumed name is in
 * `fixtures/concept-refs.ts`.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import { cliOk, goalWorld } from "./fixtures/concept-goals.ts";
import {
	cliRef,
	cliRefAdd,
	cliRefDelete,
	cliRefEdit,
	conceptWithRefs,
	hasNothingOf,
	missingRefRules,
	namesRef,
	REF_SESSIONS,
	refEdit,
	refOf,
	refShows,
	refsAre,
} from "./fixtures/concept-refs.ts";
import { cliRefused, rulesOf, version } from "./fixtures/concept-stages.ts";
import { CONCEPT_STALE, conceptAdd, openConcept } from "./fixtures/concepts.ts";
import { repoSetup, repoTeardown } from "./fixtures/repo-world.ts";

before(async () => {
	await repoSetup("fox-e2e-concept-refs-sessions-", { web: true });
});
afterEach(repoTeardown);
after(async () => {
	await closeBrowser();
});

const SOIL = version("Soil notes", "Soil");
const FROST = version("Frost dates", "Frost");
const OWNERS = version("Soil by the owner", "Owner");
const EVIL = version("Evil", "Evil");
const soil = refOf(SOIL, "Before choosing plants");
const frost = refOf(FROST, "When setting a sowing date");
const owners = refOf(OWNERS, "Before digging");
const evil = refOf(EVIL, "Never");

for (const [who, open] of Object.entries(REF_SESSIONS))
	describe(`${who} and its concept's refs (FOX-272)`, () => {
		test(`${who}'s first message lists each ref's id, title and when to read it but none of their text, which it reads by id [FOX-272 AC3]`, async () => {
			const { w, http, page } = await goalWorld();
			const c = await conceptWithRefs(page, http, "Garden", [soil, frost]);
			const s = await open(w, page, c);
			for (const [id, r, v] of [
				["R1", soil, SOIL],
				["R2", frost, FROST],
			] as const) {
				namesRef(s.first, id, [r.title, r.when]);
				hasNothingOf(s.first, v);
				hasNothingOf(rulesOf(s.argv), v);
				assert.deepEqual(await cliRef(s.env, id), { id, ...r });
			}
		});

		test(`${who} adds a ref and edits one: the concept's page shows both; it reads another concept's ref but cannot add to or edit those [FOX-272 AC4]`, async () => {
			const { w, http, page } = await goalWorld();
			const b = await conceptWithRefs(page, http, "Kitchen", [frost]);
			const a = await conceptWithRefs(page, http, "Garden", [soil]);
			const s = await open(w, page, a);
			const pond = version("Pond", "Pond");
			const clay = version("Clay", "Clay");
			const added = refOf(pond, "Before digging the pond");
			const edited = refOf(clay, "Before any digging");
			await cliRef(s.env, "R1");
			cliOk(await cliRefEdit(s.env, "R1", edited));
			cliOk(await cliRefAdd(s.env, added));
			await openConcept(page, a);
			await refsAre(page, [
				{ id: "R1", ...edited },
				{ id: "R2", ...added },
			]);
			await refShows(page, "R1", clay, [SOIL]);
			await refShows(page, "R2", pond);

			const kitchens = { id: "R1", ...frost };
			assert.deepEqual(await cliRef(s.env, "R1", b.id), kitchens);
			cliRefused("edit B's", await cliRefEdit(s.env, "R1", evil, b.id));
			cliRefused("add to B", await cliRefAdd(s.env, evil, b.id));
			assert.deepEqual(await cliRef(s.env, "R1", b.id), kitchens);
			await openConcept(page, b);
			await refsAre(page, [kitchens]);
			await refShows(page, "R1", FROST);
		});

		test(`the owner saves a ref after ${who} read it: the session's edit of the old version is refused and the owner's stays; once read again it can edit [FOX-272 AC5]`, async () => {
			const { w, http, page } = await goalWorld();
			const c = await conceptWithRefs(page, http, "Garden", [soil]);
			const s = await open(w, page, c);
			assert.deepEqual(await cliRef(s.env, "R1"), { id: "R1", ...soil });
			await openConcept(page, c);
			await refEdit(page, "R1", owners);
			// Trying once more without reading does not help.
			for (const what of ["first try", "second try"]) {
				const r = await cliRefEdit(s.env, "R1", evil);
				cliRefused(what, r);
				assert.match(r.stderr, CONCEPT_STALE, what);
			}
			await page.reload();
			await refsAre(page, [{ id: "R1", ...owners }]);
			await refShows(page, "R1", OWNERS);
			assert.deepEqual(await cliRef(s.env, "R1"), { id: "R1", ...owners });
			cliOk(await cliRefEdit(s.env, "R1", frost));
			await refsAre(page, [{ id: "R1", ...frost }]);
		});

		test(`${who} tries to delete a ref: refused, the ref stays as it was [FOX-272 AC9]`, async () => {
			const { w, http, page } = await goalWorld();
			const c = await conceptWithRefs(page, http, "Garden", [soil]);
			const s = await open(w, page, c);
			await cliRef(s.env, "R1");
			cliRefused("delete", await cliRefDelete(s.env, "R1"));
			assert.deepEqual(await cliRef(s.env, "R1"), { id: "R1", ...soil });
			await openConcept(page, c);
			await refsAre(page, [{ id: "R1", ...soil }]);
		});

		test(`${who} is told what goes in the text and what in refs, that a decision is written in one place only, and that the text wins [FOX-272 AC10]`, async () => {
			const { w, http, page } = await goalWorld();
			const c = await conceptAdd(http, "Garden", "beds and paths");
			const s = await open(w, page, c);
			assert.deepEqual(missingRefRules(rulesOf(s.argv)), []);
		});
	});
