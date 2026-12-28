/**
 * FOX-134 in headless Chromium: Delete on a repo's settings page
 * (`#/repos/<name>`), a two-step confirm. Confirmed, the repo leaves the
 * hub's list (Repos tab, the three repo selects, the list runners get) and
 * its drafts are cancelled; refused, naming them, while it has unfinished
 * tickets past draft. Finished tickets and the runners' clones stay. Each
 * test its own hub with one runner the page is paired with
 * (`fixtures/repo-world.ts`).
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import type { Locator, Page } from "playwright";
import { closeBrowser } from "./fixtures/browser.ts";
import { msToggle } from "./fixtures/multi-select.ts";
import {
	type RepoWorld,
	repoAdded,
	repoList,
	repoListed,
	repoPage,
	repoReady,
	repoReboot,
	repoRunner,
	repoSetup,
	repoTeardown,
	repoTicket,
	repoWorld,
} from "./fixtures/repo-world.ts";
import {
	button,
	detailSub,
	openTicket,
	reloadTickets,
	ticketDetail,
	ticketForm,
	ticketHead,
	ticketList,
	ticketNew,
	ticketRow,
} from "./fixtures/tickets-ui.ts";
import { git, sleep, waitFor } from "./fixtures/util.ts";

const APP = { name: "demo-app", path: "work/demo-app" };
const OTHER = { name: "other-app", path: "work/other-app" };

before(async () => {
	await repoSetup("fox-e2e-repo-delete-", { web: true });
});
afterEach(repoTeardown);
after(async () => {
	await closeBrowser();
});

const main = (page: Page) => page.locator("fox-app main");
const repoCard = (page: Page, name: string) =>
	main(page).locator(`[data-repo="${name}"]`);
const tab = (page: Page, name: string) =>
	page.locator("nav.tabs").getByRole("button", { name, exact: true });

/** Both repos, signed, the one to delete with a deploy script. */
async function twoRepos(w: RepoWorld) {
	await repoAdded(w, { ...APP, url: w.up, deploy: "echo deploy-demo\n" });
	await repoAdded(w, { ...OTHER, url: w.up });
}

function draftOf(w: RepoWorld, repo: string, title: string) {
	return w.tickets.create(
		{
			title,
			repo,
			story: `As the owner I want ${title}.`,
			acceptance: ["do it"],
		},
		"user",
	).id;
}

function cancelledOf(w: RepoWorld, repo: string, title: string) {
	const id = draftOf(w, repo, title);
	w.tickets.setStatusByUser(id, "cancelled");
	return id;
}

type Unfinished = "ready" | "running" | "review" | "blocked";

/** A ticket of `repo` in `status`; a ready one waits for `waitsFor`, so no runner starts it. */
async function ticketIn(
	w: RepoWorld,
	repo: string,
	status: Unfinished | "done",
	waitsFor: number,
) {
	const id = await repoReady(w, `a ${status} one`, repo);
	// No await from here on: the scheduler must not see it ready and free.
	if (status === "ready") {
		w.tickets.setDependsOn(id, [waitsFor], "user");
		return id;
	}
	const sid = `by-hand-${id}`;
	w.tickets.start(id, sid);
	if (status === "blocked")
		w.tickets.sessionOp(id, sid, "blocker", { where: "here", need: "a word" });
	if (status === "review" || status === "done")
		w.tickets.sessionOp(id, sid, "status", { status: "review" });
	if (status === "done") w.tickets.setStatusByUser(id, "done");
	assert.equal(repoTicket(w, id).status, status);
	return id;
}

/** Opens `#/repos/<name>` in place (no page load) and presses Delete; returns the two-step button. */
async function pressDelete(page: Page, name: string): Promise<Locator> {
	await page.evaluate((n) => {
		location.hash = `#/repos/${n}`;
	}, name);
	await main(page).getByLabel("Git URL", { exact: true }).waitFor();
	await main(page).getByText(`work/${name}`).first().waitFor();
	const ask = main(page).getByRole("button", { name: "Delete", exact: true });
	await ask.waitFor({ timeout: 5_000 }).catch(() => {
		throw new Error(`no Delete button on #/repos/${name}`);
	});
	// Pinned on the element: the trigger hides once pressed.
	assert.ok(
		await ask.evaluate((b) =>
			b.closest("fox-confirm")?.toggleAttribute("data-delete-probe", true),
		),
		"Delete is a two-step confirm button",
	);
	await ask.click();
	const step = main(page).locator("[data-delete-probe]");
	await button(step, "Cancel").waitFor();
	assert.ok(await repoIsListed(page, name), "one press deletes nothing");
	return step;
}

/** Whether the hub lists `name`, asked by the page itself. */
const repoIsListed = (page: Page, name: string) =>
	page.evaluate(async (n) => {
		const r = await fetch("/admin/api/repos");
		const { repos } = (await r.json()) as { repos: { name: string }[] };
		return repos.some((x) => x.name === n);
	}, name);

async function confirmDelete(page: Page, name: string) {
	const step = await pressDelete(page, name);
	await step.locator("button.danger").click();
}

const deleted = (w: RepoWorld, name: string) =>
	waitFor(
		async () => !(await repoListed(w, name)),
		`${name} off the hub's list`,
		10_000,
	);

/** The Repos list, without a page load, shows OTHER and not APP. */
async function notInReposTab(page: Page) {
	await page.evaluate(() => {
		location.hash = "#/repos";
	});
	await repoCard(page, OTHER.name).waitFor();
	await repoCard(page, APP.name).waitFor({ state: "detached" });
}

async function optionsOf(select: Locator) {
	await select.waitFor();
	return select
		.locator("option")
		.evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));
}

/** What the three repo selects offer: new ticket, editing `draft`, new chat. */
async function offered(page: Page, draft: number) {
	await reloadTickets(page);
	await button(ticketList(page), "+ New ticket").click();
	const newTicket = await optionsOf(ticketNew(page).getByLabel("Repo"));
	await openTicket(page, draft);
	await button(ticketDetail(page), "Edit").click();
	const edit = await optionsOf(ticketForm(page).getByLabel("Repo"));
	await tab(page, "Chat").click();
	const chat = main(page).locator("fox-chat");
	await button(chat, "+ New chat").click();
	const newChat = await optionsOf(
		chat.locator("section.pane.new").getByLabel("Directory"),
	);
	return { newTicket, edit, newChat };
}

const onlyOther = {
	newTicket: [OTHER.name],
	edit: [OTHER.name],
	newChat: [OTHER.name],
};
const both = {
	newTicket: [APP.name, OTHER.name],
	edit: [APP.name, OTHER.name],
	newChat: [APP.name, OTHER.name],
};

/** What the page says: the open tab and every shown toast, line by line. */
async function saidLines(page: Page) {
	const texts = [
		...(await main(page).allInnerTexts()),
		...(await page.locator("fox-toast .text").allInnerTexts()),
	];
	return texts
		.join("\n")
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
}

const idsIn = (text: string) =>
	[...new Set([...text.matchAll(/\bFOX-(\d+)\b/g)].map((m) => Number(m[1])))]
		.sort((a, b) => a - b)
		.map((n) => `FOX-${n}`);

/** Confirms Delete on `name` and waits for the refusal: exactly `ids` named, with a reason. */
async function refused(page: Page, name: string, ids: number[]) {
	const step = await pressDelete(page, name);
	const before = new Set(await saidLines(page));
	assert.deepEqual(idsIn([...before].join("\n")), [], "no ticket named yet");
	await step.locator("button.danger").click();
	const want = [...ids].sort((a, b) => a - b).map((n) => `FOX-${n}`);
	const said = await waitFor(
		async () => {
			const now = (await saidLines(page)).filter((l) => !before.has(l));
			const text = now.join("\n");
			return idsIn(text).length >= want.length && text;
		},
		`the page names ${want.join(", ")}`,
		10_000,
	);
	assert.deepEqual(idsIn(said), want, said);
	// More than the ids and the tickets' own titles: a reason.
	const reason = said
		.replace(/\bFOX-\d+\b/g, "")
		.replace(/\ba (ready|running|review|blocked) one\b/g, "");
	assert.match(reason, /[a-z]{3,}\W+[a-z]{2,}/i, `a reason: ${said}`);
}

/** Every file under `dir` but `.git`, with its content. */
function filesIn(dir: string) {
	return readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((e) => e.isFile())
		.map((e) => join(e.parentPath, e.name))
		.filter((f) => !f.startsWith(join(dir, ".git")))
		.sort()
		.map((f) => [f, readFileSync(f, "utf8")]);
}

/**
 * A TCP pass-through to the hub noting what the hub sends (its WebSocket
 * frames are plain text on the wire): `lists()` = the repo names of each
 * list pushed to the runner that dialed in through it.
 */
async function tapHub(http: string) {
	const port = Number(new URL(http).port);
	const chunks: Uint8Array[] = [];
	const server = createServer((c) => {
		const up = connect(port, "127.0.0.1");
		up.on("data", (d: Buffer) => chunks.push(d));
		c.pipe(up).pipe(c);
		c.on("error", () => up.destroy());
		up.on("error", () => c.destroy());
		c.on("close", () => up.destroy());
		up.on("close", () => c.destroy());
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const { port: own } = server.address() as { port: number };
	return {
		http: `http://127.0.0.1:${own}`,
		lists: () =>
			[
				...Buffer.concat(chunks)
					.toString("utf8")
					.matchAll(/\{"t":"repos","repos":(\[.*?\])\}/g),
			].map((m) => (JSON.parse(m[1]) as { name: string }[]).map((r) => r.name)),
		close: () => server.close(),
	};
}

describe("deleting a repo in the Repos tab (FOX-134)", () => {
	test("a repo with only done and cancelled tickets: confirmed, it leaves the Repos tab and the new ticket, draft edit and new chat selects without a reload; still gone after a reload and a hub restart [FOX-134 AC1]", async () => {
		const w = await repoWorld();
		await twoRepos(w);
		const draft = draftOf(w, OTHER.name, "a draft elsewhere");
		await ticketIn(w, APP.name, "done", draft);
		cancelledOf(w, APP.name, "a cancelled one");
		await repoRunner(w);
		const page = await repoPage(w);
		assert.deepEqual(await offered(page, draft), both, "offered before");
		await page.evaluate(() => {
			(window as unknown as { foxSamePage: boolean }).foxSamePage = true;
		});

		await confirmDelete(page, APP.name);
		await deleted(w, APP.name);
		await notInReposTab(page);
		await waitFor(
			async () =>
				JSON.stringify(await offered(page, draft)) ===
				JSON.stringify(onlyOther),
			"no select offers it",
		);
		assert.equal(
			await page.evaluate(
				() => (window as unknown as { foxSamePage?: boolean }).foxSamePage,
			),
			true,
			"the page was never reloaded",
		);

		await page.reload();
		await notInReposTab(page);
		assert.deepEqual(await offered(page, draft), onlyOther, "after a reload");

		await repoReboot(w);
		await page.reload();
		await notInReposTab(page);
		assert.deepEqual(await offered(page, draft), onlyOther, "after a restart");
		assert.deepEqual(
			(await repoList(w)).map((r) => r.name),
			[OTHER.name],
		);
	});

	test("a repo with done and cancelled tickets and several drafts: confirmed, the repo is gone and its drafts are cancelled, other tickets as they were [FOX-134 AC2]", async () => {
		const w = await repoWorld();
		await twoRepos(w);
		const elsewhere = draftOf(w, OTHER.name, "a draft elsewhere");
		const done = await ticketIn(w, APP.name, "done", elsewhere);
		const cancelled = cancelledOf(w, APP.name, "a cancelled one");
		const drafts = ["one", "two", "three"].map((t) =>
			draftOf(w, APP.name, `draft ${t}`),
		);
		const kept = [elsewhere, done, cancelled].map((id) => repoTicket(w, id));
		await repoRunner(w);
		const page = await repoPage(w);
		await reloadTickets(page);
		for (const id of drafts) await ticketRow(page, id).waitFor();

		await confirmDelete(page, APP.name);
		await deleted(w, APP.name);
		await notInReposTab(page);
		assert.deepEqual(
			drafts.map((id) => repoTicket(w, id).status),
			["cancelled", "cancelled", "cancelled"],
		);
		assert.deepEqual(
			[elsewhere, done, cancelled].map((id) => repoTicket(w, id)),
			kept,
		);
		// The page says so too: off the default list (nothing finished), Cancelled when opened.
		await reloadTickets(page);
		await ticketRow(page, elsewhere).waitFor();
		for (const id of drafts) {
			await ticketRow(page, id).waitFor({ state: "detached" });
			await page.evaluate((n) => {
				location.hash = `#/tickets/FOX-${n}`;
			}, id);
			await ticketHead(page, id).waitFor();
			await waitFor(
				async () =>
					/Cancelled/.test((await detailSub(page).textContent()) ?? ""),
				`FOX-${id} shown as Cancelled`,
			);
		}
	});

	test("Delete, then Cancel: the repo is still there, its URL, deploy script and signed config unchanged [FOX-134 AC3]", async () => {
		const w = await repoWorld();
		await twoRepos(w);
		const draft = draftOf(w, APP.name, "a draft");
		const listed = await repoListed(w, APP.name);
		const stored = w.repos.get(APP.name);
		assert.ok(listed?.signed && stored?.config, "signed before");
		const ticket = repoTicket(w, draft);
		await repoRunner(w);
		const page = await repoPage(w);

		const step = await pressDelete(page, APP.name);
		await button(step, "Cancel").click();
		await button(step, "Delete").waitFor();
		// Time for a request that should not have gone out.
		await sleep(500);
		assert.deepEqual(await repoListed(w, APP.name), listed);
		assert.deepEqual(w.repos.get(APP.name), stored);
		assert.deepEqual(repoTicket(w, draft), ticket, "the draft too");
		await page.reload();
		const url = main(page).getByLabel("Git URL", { exact: true });
		await waitFor(
			async () => (await url.inputValue()) === w.up,
			"the settings page still has its URL",
		);
		assert.equal(
			await main(page)
				.getByLabel("Deploy script", { exact: true })
				.inputValue(),
			"echo deploy-demo\n",
		);
		await tab(page, "Repos").click();
		await button(main(page), "List").click();
		await repoCard(page, APP.name).waitFor();
	});

	test("ready, running, review and blocked tickets and a draft: refused with a reason naming those four, not the draft or the finished ones; repo, settings and draft unchanged [FOX-134 AC4]", async () => {
		const w = await repoWorld();
		await twoRepos(w);
		const elsewhere = draftOf(w, OTHER.name, "a draft elsewhere");
		const draft = draftOf(w, APP.name, "the draft");
		const done = await ticketIn(w, APP.name, "done", elsewhere);
		const cancelled = cancelledOf(w, APP.name, "a cancelled one");
		const blocking: number[] = [];
		for (const s of ["ready", "running", "review", "blocked"] as const)
			blocking.push(await ticketIn(w, APP.name, s, elsewhere));
		const all = [elsewhere, draft, done, cancelled, ...blocking];
		const listed = await repoListed(w, APP.name);
		const stored = w.repos.get(APP.name);
		await repoRunner(w);
		const page = await repoPage(w);
		const tickets = all.map((id) => repoTicket(w, id));

		await refused(page, APP.name, blocking);
		assert.deepEqual(await repoListed(w, APP.name), listed);
		assert.deepEqual(w.repos.get(APP.name), stored);
		assert.deepEqual(
			all.map((id) => repoTicket(w, id)),
			tickets,
			"no ticket changed",
		);
		// Still there for the page after a reload, the draft still a draft.
		await page.reload();
		await page.evaluate(() => {
			location.hash = "#/repos";
		});
		await repoCard(page, APP.name).waitFor();
		await openTicket(page, draft);
		assert.match((await detailSub(page).textContent()) ?? "", /Draft/);
	});

	test("one unfinished ticket of any kind (ready, running, review or blocked) is enough to refuse, its repo's draft kept [FOX-134 AC4]", async () => {
		const w = await repoWorld();
		await repoAdded(w, { ...OTHER, url: w.up });
		const elsewhere = draftOf(w, OTHER.name, "a draft elsewhere");
		const cases: { name: string; id: number; draft: number }[] = [];
		for (const s of ["ready", "running", "review", "blocked"] as const) {
			const name = `${s}-app`;
			await repoAdded(w, { name, path: `work/${name}`, url: w.up });
			const draft = draftOf(w, name, "the draft");
			cases.push({ name, draft, id: await ticketIn(w, name, s, elsewhere) });
		}
		const listed = await repoList(w);
		await repoRunner(w);
		const page = await repoPage(w);
		for (const c of cases) {
			const was = [c.id, c.draft].map((id) => repoTicket(w, id));
			// A fresh page: no refusal left from the one before.
			await page.reload();
			await refused(page, c.name, [c.id]);
			assert.deepEqual(
				[c.id, c.draft].map((id) => repoTicket(w, id)),
				was,
				`${c.name}: tickets unchanged`,
			);
		}
		assert.deepEqual(await repoList(w), listed, "every repo unchanged");
	});

	test("a done ticket of a deleted repo is still in the ticket list and opens, with the repo's name [FOX-134 AC5]", async () => {
		const w = await repoWorld();
		await twoRepos(w);
		const elsewhere = draftOf(w, OTHER.name, "a draft elsewhere");
		const done = await ticketIn(w, APP.name, "done", elsewhere);
		await repoRunner(w);
		const page = await repoPage(w);

		await confirmDelete(page, APP.name);
		await deleted(w, APP.name);
		await reloadTickets(page);
		// The default filter hides finished tickets.
		await msToggle(ticketList(page).locator("fox-multi-select"), "Done");
		const shown = async () => {
			await openTicket(page, done);
			const sub = (await detailSub(page).textContent()) ?? "";
			assert.match(sub, /Done/);
			assert.ok(sub.includes(APP.name), `the repo's name: ${sub}`);
			assert.match(
				(await ticketHead(page, done).textContent()) ?? "",
				/a done one/,
			);
		};
		await shown();
		await page.reload();
		await shown();
	});

	test("a runner with a clone of the deleted repo: the clone and its files stay, an untracked one too, and the list it was sent no longer has the repo [FOX-134 AC6]", async () => {
		const w = await repoWorld({ clone: [APP.path, OTHER.path] });
		await twoRepos(w);
		const dir = join(w.home, APP.path);
		writeFileSync(join(dir, "notes.txt"), "not committed\n");
		const state = () => ({
			files: filesIn(dir),
			head: git(dir, "rev-parse", "HEAD"),
			status: git(dir, "status", "--porcelain"),
		});
		const was = state();
		assert.equal(was.files.length, 2);
		assert.equal(was.status, "?? notes.txt");
		const hub = await tapHub(w.http);
		try {
			w.runner = await repoRunner({ ...w, http: hub.http });
			await waitFor(
				() => hub.lists().at(-1)?.join() === `${APP.name},${OTHER.name}`,
				"the runner was sent both repos",
			);
			const page = await repoPage(w);

			await confirmDelete(page, APP.name);
			await deleted(w, APP.name);
			await waitFor(
				() => hub.lists().at(-1)?.join() === OTHER.name,
				"the runner was sent the list without it",
			);
			// A few of the runner's self-checks (150ms) later.
			await sleep(1000);
			assert.deepEqual(state(), was);
		} finally {
			hub.close();
		}
	});
});
