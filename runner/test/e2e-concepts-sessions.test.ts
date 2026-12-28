/**
 * FOX-138: the sessions a concept starts. A discussion session (bound to one
 * concept, to no repo) that updates it with the real CLI and its own env, an
 * idea that becomes a concept, what such a session may not do, and planning
 * from a concept. Claude is fake; the page is headless Chromium. Every
 * assumed name is in `fixtures/concepts.ts`.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	CONCEPT_STALE,
	CONCEPT_STEP,
	conceptAdd,
	conceptBody,
	conceptCliCreate,
	conceptCliUpdate,
	conceptGet,
	conceptList,
	conceptPress,
	conceptRow,
	conceptShown,
	conceptShows,
	conceptTextBox,
	conceptToast,
	discussConcept,
	discussIdea,
	openConcept,
	openConceptChat,
	openConcepts,
	planConcept,
} from "./fixtures/concepts.ts";
import {
	type RepoWorld,
	repoAdded,
	repoDevice,
	repoPage,
	repoRunner,
	repoSetup,
	repoTeardown,
	repoWorld,
} from "./fixtures/repo-world.ts";
import { runnerCli, sleep, waitFor } from "./fixtures/util.ts";

const APP = { name: "demo-app", path: "work/demo-app" };
const OTHER = { name: "other-repo", path: "work/other-repo" };
/** Several lines, so "the full text" means all of it. */
const TEXT =
	"# Watering\n\nopening line\n\n- sensor in each bed\n\nclosing line";

before(async () => {
	await repoSetup("fox-e2e-concept-sessions-", { web: true });
});
afterEach(repoTeardown);
after(async () => {
	await closeBrowser();
});

/** Two listed repos with clones, a runner, a paired page. */
async function sessionWorld() {
	const w = await repoWorld({ clone: [APP.path, OTHER.path] });
	for (const r of [APP, OTHER]) await repoAdded(w, { ...r, url: w.up });
	await repoRunner(w);
	return { w, http: w.http, page: await repoPage(w) };
}

/** The values after `flag`, up to the next flag; [] without it. */
function flagValues(argv: string[], flag: string) {
	const at = argv.indexOf(flag);
	if (at === -1) return [];
	const rest = argv.slice(at + 1);
	const end = rest.findIndex((a) => a.startsWith("--"));
	return end === -1 ? rest : rest.slice(0, end);
}

const ok = (r: { code: number | null; stderr: string }) =>
	assert.equal(r.code, 0, r.stderr);

/** Every ticket with its events: equal before and after = nothing changed. */
const ticketState = (w: RepoWorld) =>
	w.tickets.list().map((t) => ({ t, events: w.tickets.events(t.id) }));

describe("sessions on a concept (FOX-138)", () => {
	test("Discuss: the session's first message has the title, the full text and the owner's message; when it updates the concept the open detail shows the new text [FOX-138 AC6]", async () => {
		const { w, http, page } = await sessionWorld();
		const c = await conceptAdd(http, "Smart watering", TEXT);
		const s = await discussConcept(w, page, c, "is one sensor enough?");
		for (const part of ["Smart watering", TEXT, "is one sensor enough?"])
			assert.ok(s.first.includes(part), `${part} in: ${s.first}`);
		await openConcept(page, c);
		await conceptShows(conceptBody(page), "opening line");
		ok(await conceptCliUpdate(s.env, "# Watering\n\ntwo sensors per bed"));
		await conceptShows(conceptBody(page), "two sensors per bed");
		assert.doesNotMatch(
			(await conceptBody(page).textContent()) ?? "",
			/opening line/,
		);
		assert.equal((await conceptGet(http, c.id)).title, "Smart watering");
	});

	test("a discussion session is bound to no repo and edits no files: no repo dir given, cwd outside every clone, the edit tools off [FOX-138 AC6]", async () => {
		const { w, http, page } = await sessionWorld();
		const c = await conceptAdd(http, "Smart watering", TEXT);
		const s = await discussConcept(w, page, c, "go on");
		const denied = flagValues(s.argv, "--disallowedTools");
		for (const t of ["Edit", "Write", "NotebookEdit"])
			assert.ok(denied.includes(t), `${t} disallowed`);
		const dirs = [s.cwd, ...flagValues(s.argv, "--add-dir")];
		for (const r of [APP, OTHER]) {
			const clone = join(w.home, r.path);
			for (const d of dirs)
				assert.ok(d !== clone && !d.startsWith(`${clone}/`), `${d} in a repo`);
		}
	});

	test("the discussion session updates the concept while the owner edits it: the owner's Save is refused as already updated, the session's text stays stored, the typed text stays [FOX-138 AC4]", async () => {
		const { w, http, page } = await sessionWorld();
		const c = await conceptAdd(http, "Smart watering", TEXT);
		const s = await discussConcept(w, page, c, "improve it");
		await openConcept(page, c);
		await conceptPress(page, "Edit");
		await conceptTextBox(page).fill("owner typing", { timeout: CONCEPT_STEP });
		ok(await conceptCliUpdate(s.env, "session version"));
		// Let the change's hint reach the page (see the two-page test).
		await sleep(400);
		assert.equal(await conceptTextBox(page).inputValue(), "owner typing");
		await conceptPress(page, "Save");
		await conceptToast(page)
			.filter({ hasText: CONCEPT_STALE, visible: true })
			.waitFor({ timeout: CONCEPT_STEP });
		assert.equal(await conceptTextBox(page).inputValue(), "owner typing");
		assert.equal((await conceptGet(http, c.id)).text.trim(), "session version");
	});

	test("New concept: no concept until the session records its first version; then the list shows it and its detail leads back to that chat [FOX-138 AC7]", async () => {
		const { w, http, page } = await sessionWorld();
		const s = await discussIdea(w, page, "a lamp that follows the sun");
		assert.ok(s.first.includes("a lamp that follows the sun"), s.first);
		assert.deepEqual(await conceptList(http), []);
		await openConcepts(page);
		ok(await conceptCliCreate(s.env, "Sun lamp", "first version text"));
		await conceptRow(page, "Sun lamp").click({ timeout: CONCEPT_STEP });
		await conceptShown(page, "Sun lamp");
		await conceptShows(conceptBody(page), "first version text");
		assert.equal(await openConceptChat(page), s.sid);
		// It is that session's concept now: it can go on updating it.
		ok(await conceptCliUpdate(s.env, "second version text"));
		const all = await conceptList(http);
		assert.equal(all.length, 1);
		assert.equal(
			(await conceptGet(http, all[0].id)).text.trim(),
			"second version text",
		);
	});

	test("the session list names an idea's discussion by the idea, in no repo (FOX-138)", async () => {
		const { w, page } = await sessionWorld();
		const s = await discussIdea(w, page, "a lamp that follows the sun");
		const d = await repoDevice(w);
		await waitFor(() => d.isOnline("nova"), "device sees the runner");
		const { sessions } = await d.request<
			{ sessions: { sessionId: string; title: string; repo: string }[] },
			"session.list"
		>("session.list", {});
		const listed = sessions.find((x) => x.sessionId === s.sid);
		assert.match(listed?.title ?? "", /^My idea: a lamp that follows the sun/);
		assert.equal(listed?.repo, "");
	});

	test("a session bound to concept A cannot update concept B, create or change a ticket draft, or change a ticket's status; all data stays [FOX-138 AC8]", async () => {
		const { w, http, page } = await sessionWorld();
		const a = await conceptAdd(http, "Concept A", "text of a");
		const b = await conceptAdd(http, "Concept B", "text of b");
		const draft = w.tickets.create(
			{
				title: "A draft",
				repo: APP.name,
				story: "As the owner I want a draft.",
				acceptance: ["it works"],
			},
			"user",
		).id;
		const s = await discussConcept(w, page, a, "let us talk");
		// Its own concept it can: so a refusal below is not a broken CLI.
		ok(await conceptCliUpdate(s.env, "a by its session"));
		const tickets = ticketState(w);
		const bStored = await conceptGet(http, b.id);
		const aStored = await conceptGet(http, a.id);

		const refused = async (what: string, r: ReturnType<typeof runnerCli>) => {
			const { code, stderr } = await r;
			assert.notEqual(code, 0, `${what} is refused`);
			assert.ok(stderr.trim(), `${what}: says why`);
			assert.deepEqual(ticketState(w), tickets, `${what}: tickets unchanged`);
			assert.deepEqual(await conceptGet(http, b.id), bStored, what);
			assert.deepEqual(await conceptGet(http, a.id), aStored, what);
		};
		await refused(
			"update concept B",
			conceptCliUpdate(s.env, "evil", { id: b.id, title: "evil" }),
		);
		const spec = ["--title", "evil", "--story", "evil", "--criterion", "evil"];
		await refused(
			"create a ticket draft",
			runnerCli(s.env, [
				...["ticket", "draft", "create", "--repo", APP.name],
				...["--weight", "light", ...spec],
			]),
		);
		await refused(
			"update a ticket draft",
			runnerCli(s.env, ["ticket", "draft", "update", `FOX-${draft}`, ...spec]),
		);
		for (const env of [s.env, { ...s.env, FOX_TICKET: String(draft) }])
			for (const status of ["running", "review"])
				await refused(
					`ticket status ${status}`,
					runnerCli(env, ["ticket", "status", status]),
				);
		assert.equal((await conceptList(http)).length, 2);
	});

	test("Start planning on a picked repo: a planner on that repo, the page goes to its chat, its first message has the title and full text; the concept stays as it was [FOX-138 AC9]", async () => {
		const { w, http, page } = await sessionWorld();
		const c = await conceptAdd(http, "Smart watering", TEXT);
		const stored = await conceptGet(http, c.id);
		const s = await planConcept(w, page, c, OTHER.name);
		for (const part of ["Smart watering", TEXT])
			assert.ok(s.first.includes(part), `${part} in: ${s.first}`);
		const clone = join(w.home, OTHER.path);
		assert.deepEqual(flagValues(s.argv, "--add-dir"), [clone]);
		const d = await repoDevice(w);
		await waitFor(() => d.isOnline("nova"), "device sees the runner");
		const { sessions } = await d.request<
			{ sessions: { sessionId: string; planner?: boolean; repo: string }[] },
			"session.list"
		>("session.list", {});
		const listed = sessions.find((x) => x.sessionId === s.sid);
		assert.equal(listed?.planner, true);
		// The list names a listed repo by its path under any runner's home.
		assert.equal(listed?.repo, OTHER.path);
		assert.deepEqual(await conceptGet(http, c.id), stored);
	});
});
