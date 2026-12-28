/**
 * FOX-167: a new chat or planner is not bound by which repos a runner
 * handles (FOX-149). The repo setting only steers Auto: first the first
 * online runner in the order that takes chats and handles the repo, else
 * the first online one that takes chats. New chat's Runner select lists
 * every runner that takes chats, and the hub refuses none of them for the
 * repo; a runner without a clone clones it first (FOX-128). Chat off
 * (FOX-121) still keeps a runner out of every new chat, and tickets stay
 * as FOX-149 has them (scheduling, manual start, reassign).
 *
 * World: fixtures/repo-runners.ts (NOVA and Rho, repos fox and
 * win-app; `win-app` stands for the spec's other-repo). "No clone" is the
 * Rho's clone of win-app removed before the runner starts.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { signAuthorization } from "@fox/shared";
import type { Page } from "playwright";
import { closeBrowser } from "./fixtures/browser.ts";
import type { FinishWorld } from "./fixtures/finish-world.ts";
import {
	autoStart,
	reassignTo,
	sessionDirs,
	sessionInitLine,
} from "./fixtures/reassign.ts";
import {
	type RrWorld,
	rrApi,
	rrDevice,
	rrDeviceKey,
	rrPage,
	rrPath,
	rrRunner,
	rrSetRepos,
	rrSetup,
	rrTab,
	rrTeardown,
	rrTicket,
	rrWorld,
} from "./fixtures/repo-runners.ts";
import { button, ticketList, ticketNew } from "./fixtures/tickets-ui.ts";
import { git, runnerCli, sleep, waitFor } from "./fixtures/util.ts";

const WIN = "win-app";

before(async () => {
	await rrSetup("fox-e2e-chat-any-runner-", { web: true });
});
let cur: RrWorld | undefined;
/** rrWorld, remembered for the teardown. */
const newWorld = async (o?: Parameters<typeof rrWorld>[0]) =>
	(cur = await rrWorld(o));
afterEach(async () => {
	// Every claude up before the runners stop: one spawned during a stop
	// outlives it and keeps this file from ending.
	const w = cur;
	cur = undefined;
	if (w)
		for (const id of ["nova", "rho"] as const)
			for (const sid of await sessionDirs(fw(w), id))
				await sessionInitLine(fw(w), id, sid);
	await rrTeardown();
});
after(async () => {
	await closeBrowser();
});

/** The reassign fixtures need only the parts both worlds share. */
const fw = (w: RrWorld) => w as unknown as FinishWorld;

/** `f` stays true for `ms`. */
async function stays(
	f: () => boolean | Promise<boolean>,
	what: string,
	ms = 1500,
) {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(50))
		assert.ok(await f(), what);
}

const chatTab = (page: Page) => page.locator("fox-app main > fox-chat");
const optionValues = (sel: ReturnType<Page["locator"]>) =>
	sel
		.locator("option")
		.evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));

/** Takes runner `id`'s clone of `repo` away (it never had one). */
const noClone = (w: RrWorld, id: "nova" | "rho", repo: string) =>
	rm(join(w.homes[id], rrPath(repo)), { recursive: true, force: true });

/** The owner sets runner `id`'s capabilities (FOX-121's API). */
async function setCaps(w: RrWorld, id: string, caps: Record<string, boolean>) {
	const r = await rrApi(w, "PUT", `/runners/${id}/caps`, { caps });
	assert.equal(r.status, 200, `PUT caps ${id}: ${r.text}`);
}

/** The one session on runner `id`, once there is one. */
async function onlySession(w: RrWorld, id: "nova" | "rho") {
	await waitFor(
		async () => (await sessionDirs(fw(w), id)).length === 1,
		`one session on ${id}`,
	);
	return (await sessionDirs(fw(w), id))[0];
}

/** The clone at `dir` came from win-app's Git URL, remote fox-sync. */
function clonedFromUrl(w: RrWorld, dir: string) {
	assert.ok(existsSync(dir), `${dir} cloned`);
	assert.equal(git(dir, "remote"), "fox-sync");
	assert.equal(git(dir, "remote", "get-url", "fox-sync"), w.ups[WIN]);
}

/** New chat's form in the Chat tab, Directory `repo`; the form and its Runner select. */
async function newChatIn(page: Page, repo: string) {
	await rrTab(page, "Chat");
	await chatTab(page).getByRole("button", { name: "+ New chat" }).click();
	const form = chatTab(page).locator("section.pane.new");
	await form.getByRole("heading", { name: "New chat" }).waitFor();
	await form.getByLabel("Directory").selectOption(repo);
	const sel = form.locator("select[name=runner]");
	await sel.locator('option[value="nova"]').waitFor({ state: "attached" });
	return { form, sel };
}

describe("new chats and planners on any runner that takes chats (FOX-167)", () => {
	test("no runner handles win-app, Rho first, Rho without a clone: + New ticket on win-app starts the planner on the Rho, which clones from the Git URL, reads win-app and creates a win-app draft; no 'No online runner handles' [FOX-167 AC1]", async () => {
		const w = await newWorld({ order: ["rho", "nova"] });
		for (const id of ["nova", "rho"] as const)
			assert.deepEqual(await rrSetRepos(w, id, { [WIN]: false }), [WIN]);
		await noClone(w, "rho", WIN);
		await rrRunner(w, "nova");
		await rrRunner(w, "rho");
		const { page } = await rrPage(w);
		await rrTab(page, "Tickets");
		await button(ticketList(page), "+ New ticket").click();
		const box = ticketNew(page);
		await box
			.getByLabel("What do you want to build?")
			.fill("FOX-167 AC1 plan win-app");
		await box.getByLabel("Repo").selectOption(WIN);
		await button(box, "Start planning").click();
		const toast = page.locator("fox-toast .text");
		const opened = await waitFor(
			async () => {
				if (/#\/chat\/[^/]+$/.test(page.url())) return "chat";
				const said = (await toast.allInnerTexts()).join(" ").trim();
				return said ? `toast: ${said}` : undefined;
			},
			"the planner's chat opens or the page says why not",
			15_000,
		);
		assert.equal(opened, "chat", opened);
		assert.doesNotMatch(
			((await page.locator("fox-app").textContent()) ?? "") +
				(await toast.allInnerTexts()).join(" "),
			/No online runner handles/,
		);
		const sid = decodeURIComponent(
			new URL(page.url()).hash.slice("#/chat/".length),
		);
		assert.equal(await onlySession(w, "rho"), sid, "the planner is on the Rho");
		assert.deepEqual(await sessionDirs(fw(w), "nova"), [], "nothing on NOVA");
		const clone = join(w.homes.rho, rrPath(WIN));
		clonedFromUrl(w, clone);
		const init = await sessionInitLine(fw(w), "rho", sid);
		const i = init.argv.indexOf("--add-dir");
		assert.ok(i >= 0, `the planner gets the repo dir: ${init.argv.join(" ")}`);
		const dir = init.argv[i + 1];
		assert.equal(dir, clone);
		assert.equal(await readFile(join(dir, "a.txt"), "utf8"), `${WIN}\n`);
		const made = await runnerCli(init.foxEnv, [
			...["ticket", "draft", "create", "--repo", WIN, "--weight", "light"],
			...["--title", "FOX-167 AC1 draft", "--story", "As the owner I want it."],
			...["--criterion", "it works"],
		]);
		assert.equal(made.code, 0, made.stderr);
		const draft = w.tickets.list().find((t) => t.title === "FOX-167 AC1 draft");
		assert.ok(draft, "the draft is stored");
		assert.equal(draft.repo, WIN);
		assert.equal(draft.status, "draft");
	});

	test("Rho first, only NOVA handles win-app: Auto opens a win-app chat and a win-app planner on NOVA [FOX-167 AC2]", async () => {
		const w = await newWorld({ order: ["rho", "nova"] });
		assert.deepEqual(await rrSetRepos(w, "rho", { [WIN]: false }), [WIN]);
		await rrRunner(w, "nova");
		await rrRunner(w, "rho");
		const d = await rrDevice(w);
		// The page hands its device the hub's repo list (chat.ts); so here.
		d.repos = w.repos.list();
		await waitFor(
			() => d.runner("rho")?.online && d.isOnline("nova"),
			"device sees both",
		);
		const chat = await d.command("session.create", {
			cwd: rrPath(WIN),
			prompt: "FOX-167 AC2 Auto chat",
		});
		assert.equal(chat.ok, true, chat.error ?? "");
		const plan = await d.command("session.create", {
			cwd: rrPath(WIN),
			prompt: "FOX-167 AC2 Auto planner",
			planner: true,
		});
		assert.equal(plan.ok, true, plan.error ?? "");
		await waitFor(
			async () => (await sessionDirs(fw(w), "nova")).length === 2,
			"both on NOVA",
		);
		assert.deepEqual(await sessionDirs(fw(w), "rho"), [], "nothing on the Rho");

		// The page's Auto too.
		const { page } = await rrPage(w);
		const { form, sel } = await newChatIn(page, WIN);
		await sel.selectOption("");
		await form.getByLabel("Prompt").fill("FOX-167 AC2 Auto in the page");
		await button(form, "Start plain chat").click();
		await waitFor(
			async () => (await sessionDirs(fw(w), "nova")).length === 3,
			"the page's chat on NOVA",
		);
		assert.deepEqual(await sessionDirs(fw(w), "rho"), [], "nothing on the Rho");
	});

	test("Rho does not handle win-app and has no clone: New chat in win-app lists NOVA and Rho; picking the Rho opens it there after a clone, and the hub refuses no chat sent to the Rho [FOX-167 AC3]", async () => {
		const w = await newWorld();
		assert.deepEqual(await rrSetRepos(w, "rho", { [WIN]: false }), [WIN]);
		await noClone(w, "rho", WIN);
		await rrRunner(w, "nova");
		await rrRunner(w, "rho");
		const { page } = await rrPage(w);
		const { form, sel } = await newChatIn(page, WIN);
		await waitFor(
			async () => (await optionValues(sel)).includes("rho"),
			`the Rho listed for win-app: ${JSON.stringify(await optionValues(sel))}`,
			5000,
		);
		const opts = await optionValues(sel);
		for (const v of ["", "nova", "rho"])
			assert.ok(opts.includes(v), `${v || "Auto"} listed: ${opts}`);
		await sel.selectOption("rho");
		await form.getByLabel("Prompt").fill("FOX-167 AC3 on the Rho");
		await button(form, "Start plain chat").click();
		const sid = await onlySession(w, "rho");
		assert.deepEqual(await sessionDirs(fw(w), "nova"), [], "nothing on NOVA");
		clonedFromUrl(w, join(w.homes.rho, rrPath(WIN)));
		assert.ok(sid);

		// Sent straight to the Rho: the hub lets it through.
		const d = await rrDevice(w);
		await waitFor(() => d.runner("rho")?.online, "device sees the Rho");
		const direct = await d.command(
			"session.create",
			{ cwd: rrPath(WIN), prompt: "FOX-167 AC3 straight to the Rho" },
			undefined,
			"rho",
		);
		assert.equal(direct.ok, true, direct.error ?? "");
		await waitFor(
			async () => (await sessionDirs(fw(w), "rho")).length === 2,
			"the second chat on the Rho",
		);
	});

	test("Rho's Chat off, Rho first: in fox and win-app the Runner select has no Rho, Auto opens on NOVA, and a chat or planner sent to the Rho is refused [FOX-167 AC4]", async () => {
		const w = await newWorld({ order: ["rho", "nova"] });
		await setCaps(w, "rho", { chat: false });
		await rrRunner(w, "nova");
		await rrRunner(w, "rho");
		const d = await rrDevice(w);
		await waitFor(
			() => d.runner("rho")?.online && d.isOnline("nova"),
			"device sees both",
		);
		for (const repo of ["fox", WIN])
			for (const planner of [false, true]) {
				const r = await d.command(
					"session.create",
					{
						cwd: rrPath(repo),
						prompt: `FOX-167 AC4 to the Rho ${repo}`,
						...(planner && { planner: true }),
					},
					undefined,
					"rho",
				);
				assert.equal(r.ok, false, `${repo} planner=${planner} refused`);
				assert.match(r.error ?? "", /does not take new chats/);
			}
		assert.deepEqual(await sessionDirs(fw(w), "rho"), [], "nothing on the Rho");
		const plan = await d.command("session.create", {
			cwd: rrPath(WIN),
			prompt: "FOX-167 AC4 Auto planner",
			planner: true,
		});
		assert.equal(plan.ok, true, plan.error ?? "");
		await onlySession(w, "nova");

		const { page } = await rrPage(w);
		let n = 1;
		for (const repo of ["fox", WIN]) {
			const { form, sel } = await newChatIn(page, repo);
			await stays(
				async () => !(await optionValues(sel)).includes("rho"),
				`no Rho for ${repo}`,
				1000,
			);
			await sel.selectOption("");
			await form.getByLabel("Prompt").fill(`FOX-167 AC4 Auto in ${repo}`);
			await button(form, "Start plain chat").click();
			n++;
			await waitFor(
				async () => (await sessionDirs(fw(w), "nova")).length === n,
				`the ${repo} chat on NOVA`,
			);
		}
		assert.deepEqual(await sessionDirs(fw(w), "rho"), [], "nothing on the Rho");
	});

	test("a win-app draft made by a planner on the Rho, approved while the Rho does not handle win-app: not scheduled on the Rho; a manual start and a reassign to the Rho are refused naming Rho and win-app [FOX-167 AC5]", async () => {
		const w = await newWorld({ order: ["rho", "nova"] });
		w.relay.setLimits({ nova: 2, rho: 2 });
		await rrRunner(w, "rho");
		const d = await rrDevice(w);
		await waitFor(() => d.runner("rho")?.online, "device sees the Rho");
		// The draft: a planner on the Rho in win-app writes it.
		const plan = await d.command(
			"session.create",
			{ cwd: rrPath(WIN), prompt: "FOX-167 AC5 plan", planner: true },
			undefined,
			"rho",
		);
		assert.equal(plan.ok, true, plan.error ?? "");
		const sid = await onlySession(w, "rho");
		const init = await sessionInitLine(fw(w), "rho", sid);
		const made = await runnerCli(init.foxEnv, [
			...["ticket", "draft", "create", "--repo", WIN, "--weight", "light"],
			...["--title", "FOX-167 AC5 draft", "--story", "As the owner I want it."],
			...["--criterion", "it works"],
		]);
		assert.equal(made.code, 0, made.stderr);
		const id = w.tickets.list().find((t) => t.title === "FOX-167 AC5 draft")
			?.id as number;
		assert.ok(id, "the draft is stored");
		assert.equal(rrTicket(w, id).repo, WIN);

		// The Rho stops handling win-app; the owner approves the draft.
		assert.deepEqual(await rrSetRepos(w, "rho", { [WIN]: false }), [WIN]);
		w.tickets.setStatusByUser(
			id,
			"ready",
			undefined,
			await signAuthorization(rrDeviceKey(), rrTicket(w, id)),
		);
		await stays(
			() => rrTicket(w, id).status === "ready" && !rrTicket(w, id).ranOn,
			"the win-app ticket stays ready, not on the Rho",
		);

		await autoStart(fw(w), d, "rho", false);
		const start = await d.command(
			"session.create",
			{ cwd: rrPath(WIN), prompt: "Start.", ticket: id, runner: "rho" },
			undefined,
			"rho",
		);
		assert.equal(start.ok, false, "a manual start on the Rho is refused");
		assert.match(start.error ?? "", /Rho/, start.error ?? "");
		assert.match(start.error ?? "", /win-app/, start.error ?? "");
		assert.equal(rrTicket(w, id).status, "ready");
		assert.deepEqual(
			await sessionDirs(fw(w), "rho"),
			[sid],
			"only the planner on the Rho",
		);

		// It ran on NOVA (offline now) and came back ready: reassign to the Rho.
		const old = `nova-old-${id}`;
		w.tickets.start(id, old, "nova");
		w.tickets.sessionOp(id, old, "blocker", { where: "測試", need: "answer" });
		w.tickets.setStatusByUser(
			id,
			"ready",
			undefined,
			await signAuthorization(rrDeviceKey(), rrTicket(w, id)),
		);
		const res = await reassignTo(fw(w), rrDeviceKey(), id, "rho");
		assert.notEqual(res.status, 200, "reassign to the Rho refused");
		assert.match(res.error ?? "", /Rho/, res.error ?? "");
		assert.match(res.error ?? "", /win-app/, res.error ?? "");
		assert.equal(rrTicket(w, id).ranOn, "nova", "still NOVA's");
	});
});
