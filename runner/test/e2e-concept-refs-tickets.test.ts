/**
 * FOX-272: tickets that name refs of their concept, and what their sessions read.
 * The page is headless Chromium, claude is fake, each test has its own hub
 * and runner (`fixtures/repo-world.ts`). Every assumed name is in
 * `fixtures/concept-refs.ts`.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	cliDraftId,
	GOAL_REPO,
	goalWorld,
	ticketText,
} from "./fixtures/concept-goals.ts";
import {
	approveTicketOnPage,
	cliDraftRefs,
	cliRefDraft,
	cliTicketRef,
	conceptWithRefs,
	hasNothingOf,
	namesRef,
	type RefContent,
	refEdit,
	refOf,
	refsAre,
	ticketRef,
	ticketShows,
} from "./fixtures/concept-refs.ts";
import { cliRefused, version } from "./fixtures/concept-stages.ts";
import {
	conceptSession,
	openConcept,
	planConcept,
} from "./fixtures/concepts.ts";
import { ticketPromptOf } from "./fixtures/phase-docs.ts";
import { autoStart } from "./fixtures/reassign.ts";
import {
	repoDevice,
	repoSetup,
	repoStatus,
	repoTeardown,
	repoTicket,
} from "./fixtures/repo-world.ts";
import { openTicket } from "./fixtures/tickets-ui.ts";

before(async () => {
	await repoSetup("fox-e2e-concept-refs-tickets-", { web: true });
});
afterEach(repoTeardown);
after(async () => {
	await closeBrowser();
});

const SOIL = version("Soil notes", "Soil");
const FROST = version("Frost dates", "Frost");
const soil = refOf(SOIL, "Before choosing plants");
const frost = refOf(FROST, "When setting a sowing date");

/** A world that starts no ticket until `run`, with concept Garden's planner. */
async function planned(refs: RefContent[]) {
	const { w, http, page } = await goalWorld();
	const d = await repoDevice(w);
	await autoStart(w, d, "nova", false);
	const c = await conceptWithRefs(page, http, "Garden", refs);
	const planner = await planConcept(w, page, c, GOAL_REPO.name);
	/** Approved ticket `id` starts; its session. */
	const run = async (id: number) => {
		await autoStart(w, d, "nova", true);
		await repoStatus(w, id, "running");
		return conceptSession(w, repoTicket(w, id).sessions.at(-1) ?? "");
	};
	return { w, http, page, c, planner, run };
}

type Planned = Awaited<ReturnType<typeof planned>>;

/** The owner edits R1 on the concept's page. */
async function ownerEditsR1({ page, c }: Planned, r: RefContent) {
	await openConcept(page, c);
	await refEdit(page, "R1", r);
}

describe("tickets that name refs (FOX-272)", () => {
	test("a planner's draft names R1: the ticket's page shows R1 and its title, not the ref it does not name [FOX-272 AC6]", async () => {
		const { page, planner } = await planned([soil, frost]);
		const id = cliDraftId(await cliRefDraft(planner.env, "Dig", ["R1"]));
		await openTicket(page, id);
		await ticketShows(page, soil.title);
		const shown = await ticketText(page);
		assert.match(shown, /R1(?!\d)/);
		assert.ok(!shown.includes(frost.title), "only the ref it names");
	});

	test("a ref the concept does not have, though another concept has it, is refused by name: no draft is made, and an existing draft keeps its ref [FOX-272 AC6]", async () => {
		const { w, http, page, planner } = await planned([soil]);
		await conceptWithRefs(page, http, "Kitchen", [soil, frost]);
		const id = cliDraftId(await cliRefDraft(planner.env, "Dig", ["R1"]));
		for (const [what, r] of [
			["create", await cliRefDraft(planner.env, "Nothing", ["R2"])],
			["update", await cliDraftRefs(planner.env, id, ["R2"])],
		] as const) {
			cliRefused(what, r);
			assert.match(r.stderr, /\bR2\b/, what);
		}
		assert.deepEqual(
			w.tickets.list().map((t) => t.title),
			["Dig"],
		);
		await openTicket(page, id);
		await ticketShows(page, soil.title);
	});

	test("the session of an approved ticket that names R1 but not R2 is told of R1 and reads its text; R2 is refused [FOX-272 AC7]", async () => {
		const o = await planned([soil, frost]);
		const id = cliDraftId(await cliRefDraft(o.planner.env, "Dig", ["R1"]));
		await approveTicketOnPage(o.w, o.page, id);
		const s = await o.run(id);
		const told = `${ticketPromptOf(s.argv)}\n${s.first}`;
		namesRef(told, "R1", [soil.title]);
		assert.ok(!told.includes(frost.title), "not told of R2");
		assert.deepEqual(await ticketRef(s.env, "R1"), { id: "R1", ...soil });
		const r = await cliTicketRef(s.env, "R2");
		cliRefused("R2", r);
		assert.match(r.stderr, /\bR2\b/);
		hasNothingOf(r.stdout + r.stderr, FROST);
	});

	test("R1 is edited before the approval, after it and while the ticket runs: its session reads R1 as it was when approved [FOX-272 AC8]", async () => {
		const o = await planned([soil]);
		const id = cliDraftId(await cliRefDraft(o.planner.env, "Dig", ["R1"]));
		const approved = refOf(version("Soil test", "Second"), soil.when);
		const later = refOf(version("Soil results", "Third"), "Later");
		const latest = refOf(version("Soil at last", "Fourth"), "Last");
		await ownerEditsR1(o, approved);
		await approveTicketOnPage(o.w, o.page, id);
		await ownerEditsR1(o, later);
		const s = await o.run(id);
		assert.deepEqual(await ticketRef(s.env, "R1"), { id: "R1", ...approved });
		await ownerEditsR1(o, latest);
		await refsAre(o.page, [{ id: "R1", ...latest }]);
		assert.deepEqual(await ticketRef(s.env, "R1"), { id: "R1", ...approved });
	});
});
