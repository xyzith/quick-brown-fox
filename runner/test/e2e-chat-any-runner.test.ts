/**
 * FOX-167: a new chat or planner is not bound by which repos a runner
 * handles (FOX-149). The repo setting only steers Auto: first the first
 * online runner in the order that takes chats and handles the repo, else
 * the first online one that takes chats. New chat's Runner select lists
 * every runner that takes chats, and the hub refuses none of them for the
 * repo; a runner without a clone clones it first (FOX-128). Chat off
 * (FOX-121) still keeps a runner out of every new chat, and tickets stay
 * as FOX-149 has them (scheduling, manual start, reassign). Tested here: what
 * Chat off and the repo setting still refuse; Auto's pick has unit tests
 * (hub/test/relay.test.ts, shared/test/protocol.test.ts).
 *
 * World: fixtures/repo-runners.ts (NOVA and Rho, repos fox and
 * win-app; `win-app` stands for the spec's other-repo).
 */

import assert from "node:assert/strict";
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
import { button } from "./fixtures/tickets-ui.ts";
import { runnerCli, sleep, waitFor } from "./fixtures/util.ts";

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
