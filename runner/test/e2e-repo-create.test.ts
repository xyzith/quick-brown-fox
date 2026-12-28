/**
 * FOX-182: a new project's repo from Quick Brown Fox. 「Create empty repo」 in the
 * Repos tab registers a signed repo and has a runner (the first online one
 * in the owner's order) git init it at its Path with one README.md commit
 * on main, remote fox-sync, pushed to the (empty) Git URL; a remote that
 * already has commits is refused. A concept's Start planning offers 「New
 * repo…」: the same creation, then a planner in the new repo. Tickets of
 * the new repo start from main, on the creating runner and on another one
 * that clones it. Names the tests assume: `fixtures/repo-create.ts`.
 * Worlds: `fixtures/repo-world.ts` (one runner) and
 * `fixtures/repo-runners.ts` (NOVA and Rho).
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import { conceptAdd, conceptGet, conceptToast } from "./fixtures/concepts.ts";
import {
	argValues,
	assertCreatedClone,
	assertInitialMain,
	CREATE_HAS_COMMITS,
	CREATE_STEP,
	createEmptyRepo,
	emptyRemote,
	type NewRepo,
	planNewRepo,
	pressPlanNewRepo,
	remoteRefs,
	reposRow,
	reposToastSays,
	usedRemote,
} from "./fixtures/repo-create.ts";
import {
	rrPage,
	rrReady,
	rrRunner,
	rrSetup,
	rrStop,
	rrTeardown,
	rrTicket,
	rrWorld,
} from "./fixtures/repo-runners.ts";
import {
	repoDevice,
	repoListed,
	repoPage,
	repoReady,
	repoRunner,
	repoSetup,
	repoStatus,
	repoTeardown,
	repoTicket,
	repoWorld,
} from "./fixtures/repo-world.ts";
import { git, waitFor } from "./fixtures/util.ts";

const NAME = "fresh-app";
const TEXT = "# Rewrite\n\nfirst line\n\n- in a new language\n\nlast line";

before(async () => {
	await repoSetup("fox-e2e-repo-create-", { web: true });
	await rrSetup("fox-e2e-repo-create-rr-", { web: true });
});
afterEach(async () => {
	await repoTeardown();
	await rrTeardown();
});
after(async () => {
	await closeBrowser();
});

/** One runner online, a paired page. */
async function createWorld() {
	const w = await repoWorld();
	await repoRunner(w);
	return { w, page: await repoPage(w) };
}

const newRepo = (dir: string, url = emptyRemote(dir, NAME)): NewRepo => ({
	name: NAME,
	url,
	path: `work/${NAME}`,
});

/** The hub lists `r` signed, with its config (what the page signed). */
async function assertListedSigned(
	w: Parameters<typeof repoListed>[0],
	r: NewRepo,
) {
	const listed = await waitFor(
		() => repoListed(w, r.name),
		`${r.name} listed`,
		CREATE_STEP,
	);
	assert.equal(listed.url, r.url);
	assert.equal(listed.path, r.path);
	assert.equal(listed.signed, true, "signed by the page");
	assert.ok(w.repos.get(r.name)?.config, "the hub stored the signed config");
}

describe("Create empty repo in the Repos tab (FOX-182)", () => {
	test("an empty remote: the repo shows in the list, signed; fox-sync's main has one README.md commit naming it; the runner's clone is on main with fox-sync [FOX-182 AC1]", async () => {
		const { w, page } = await createWorld();
		const r = newRepo(w.dir);
		await createEmptyRepo(page, r);
		await reposRow(page, r.name).waitFor({ timeout: CREATE_STEP });
		await assertListedSigned(w, r);
		assertInitialMain(r.url, r.name);
		assertCreatedClone(w.home, r);
	});

	test("a ticket of the created repo starts as usual: its worktree is made from main [FOX-182 AC2]", async () => {
		const { w, page } = await createWorld();
		const r = newRepo(w.dir);
		await createEmptyRepo(page, r);
		await reposRow(page, r.name).waitFor({ timeout: CREATE_STEP });
		const initial = assertInitialMain(r.url, r.name);
		const id = await repoReady(w, "onboarding", r.name);
		await repoStatus(w, id, "running");
		const sid = repoTicket(w, id).sessions.at(-1) as string;
		const wt = join(w.paths.stateDir, "worktrees", sid);
		await waitFor(() => existsSync(wt), "the session's worktree");
		assert.equal(
			git(wt, "rev-parse", "--path-format=absolute", "--git-common-dir"),
			join(w.home, r.path, ".git"),
		);
		assert.equal(git(wt, "merge-base", "HEAD", initial), initial, "from main");
	});

	test("a remote that already has commits: refused saying so, the remote unchanged, the repo not listed [FOX-182 AC3]", async () => {
		const { w, page } = await createWorld();
		const r = newRepo(w.dir, await usedRemote(w.dir, NAME));
		const before = remoteRefs(r.url);
		await createEmptyRepo(page, r);
		await reposToastSays(page, CREATE_HAS_COMMITS);
		assert.equal(remoteRefs(r.url), before, "remote unchanged");
		assert.equal(await repoListed(w, r.name), undefined, "not listed");
		assert.equal(await reposRow(page, r.name).count(), 0, "no row");
	});

	test("the push fails (no such remote): the page says why, the repo is not listed [FOX-182 AC5]", async () => {
		const { w, page } = await createWorld();
		const r = newRepo(w.dir, join(w.dir, "missing.git"));
		await createEmptyRepo(page, r);
		await reposToastSays(page);
		assert.equal(await repoListed(w, r.name), undefined, "not listed");
		assert.equal(await reposRow(page, r.name).count(), 0, "no row");
		assert.ok(!existsSync(join(w.dir, "missing.git")), "nothing made there");
	});
});

describe("Start planning on a new repo (FOX-182)", () => {
	test("New repo…: the repo is created as by Create empty repo, then a planner in it whose first message has the concept's title and full text and says new repo, onboarding first; the concept unchanged [FOX-182 AC4]", async () => {
		const { w, page } = await createWorld();
		const c = await conceptAdd(w.http, "Rewrite in Rune", TEXT);
		const stored = await conceptGet(w.http, c.id);
		const r = newRepo(w.dir);
		const s = await planNewRepo(w, page, c, r);
		await assertListedSigned(w, r);
		assertInitialMain(r.url, r.name);
		const clone = assertCreatedClone(w.home, r);
		assert.deepEqual(argValues(s.argv, "--add-dir"), [clone]);
		for (const part of ["Rewrite in Rune", TEXT])
			assert.ok(s.first.includes(part), `${part} in: ${s.first}`);
		assert.match(s.first, /new repo/i);
		assert.match(s.first, /onboarding/i);
		const d = await repoDevice(w);
		await waitFor(() => d.isOnline("nova"), "device sees the runner");
		const { sessions } = await d.request<
			{ sessions: { sessionId: string; planner?: boolean; repo: string }[] },
			"session.list"
		>("session.list", {});
		const listed = sessions.find((x) => x.sessionId === s.sid);
		assert.equal(listed?.planner, true);
		assert.equal(listed?.repo, r.path);
		// FOX-215: planning leaves the concept as it was, not archived.
		assert.deepEqual(await conceptGet(w.http, c.id), stored);
	});

	test("New repo… whose push fails: the Concepts tab says why, no planner starts, the repo is not listed [FOX-182 AC5]", async () => {
		const { w, page } = await createWorld();
		const c = await conceptAdd(w.http, "Rewrite in Rune", TEXT);
		const r = newRepo(w.dir, join(w.dir, "missing.git"));
		await pressPlanNewRepo(page, c, r);
		await conceptToast(page)
			.filter({ hasText: /\S/, visible: true })
			.first()
			.waitFor({ timeout: CREATE_STEP });
		assert.doesNotMatch(page.url(), /#\/chat\//, "no chat opened");
		assert.equal(await repoListed(w, r.name), undefined, "not listed");
		const d = await repoDevice(w);
		await waitFor(() => d.isOnline("nova"), "device sees the runner");
		const { sessions } = await d.request<
			{ sessions: { sessionId: string; planner?: boolean }[] },
			"session.list"
		>("session.list", {});
		assert.deepEqual(
			sessions.filter((x) => x.planner),
			[],
			"no planner session",
		);
	});
});

describe("another runner and the created repo (FOX-182)", () => {
	test("created on NOVA (first in the order): the Rho, with no clone, clones it for its first ticket and opens the worktree from main [FOX-182 AC6]", async () => {
		const w = await rrWorld({ order: ["nova", "rho"] });
		await rrRunner(w, "nova");
		await rrRunner(w, "rho");
		const page = (await rrPage(w)).page;
		const r = newRepo(w.dir);
		await createEmptyRepo(page, r);
		await reposRow(page, r.name).waitFor({ timeout: CREATE_STEP });
		const initial = assertInitialMain(r.url, r.name);
		assertCreatedClone(w.homes.nova, r);
		const rhoClone = join(w.homes.rho, r.path);
		assert.ok(!existsSync(rhoClone), "the Rho has no clone yet");

		await rrStop(w, "nova");
		const id = await rrReady(w, "onboarding", r.name);
		await waitFor(
			() => rrTicket(w, id).status === "running",
			`ticket ${id} running`,
			30_000,
		);
		assert.equal(rrTicket(w, id).ranOn, "rho");
		assert.equal(git(rhoClone, "remote", "get-url", "fox-sync"), r.url);
		const sid = rrTicket(w, id).sessions.at(-1) as string;
		const wt = join(w.paths.rho.stateDir, "worktrees", sid);
		await waitFor(() => existsSync(wt), "the Rho session's worktree");
		assert.equal(
			git(wt, "rev-parse", "--path-format=absolute", "--git-common-dir"),
			join(rhoClone, ".git"),
		);
		assert.equal(git(wt, "merge-base", "HEAD", initial), initial, "from main");
	});
});
