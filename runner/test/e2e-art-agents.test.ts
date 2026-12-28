/**
 * FOX-176: who gets an art ticket. The Art checkbox of an agent, an art
 * draft from a planner and its tag, and the scheduler looking at the art cap
 * for an art ticket and only at the tickets cap for the others.
 * Helpers: fixtures/art.ts.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { controlSocket } from "../src/paths.ts";
import { matrixBox, matrixOpen } from "./fixtures/ability-matrix.ts";
import { gateAccount, gateRunner, gateRunsOn } from "./fixtures/agent-gates.ts";
import { agentPage, agentPut, agentsListed } from "./fixtures/agents.ts";
import { artReady, toldTo } from "./fixtures/art.ts";
import { type AdminPage, closeBrowser } from "./fixtures/browser.ts";
import {
	type FinishWorld,
	finishHolds,
	finishReady,
	finishSetup,
	finishTeardown,
	finishTicket,
	finishWorld,
} from "./fixtures/finish-world.ts";
import { grokAgent, grokRunner } from "./fixtures/grok.ts";
import { sessionInitLine } from "./fixtures/reassign.ts";
import { kindDraft, kindOf } from "./fixtures/ticket-kind.ts";
import { openTicket, ticketDetail, ticketRow } from "./fixtures/tickets-ui.ts";
import { waitFor } from "./fixtures/util.ts";

let admin: AdminPage | undefined;

before(() => finishSetup("fox-e2e-art-agents-", { web: true }));
afterEach(async () => {
	await admin?.context.close().catch(() => {});
	admin = undefined;
	await finishTeardown();
});
after(() => closeBrowser());

const novaPage = (w: FinishWorld) =>
	agentPage(w.http, controlSocket(w.paths.nova), "nova");

describe("the art cap (FOX-176)", () => {
	test("the Art checkbox of a claude and of a Grok agent is saved, and shows the same after a reload [FOX-176 AC1]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { d } = await grokRunner(w, "nova");
		const grok = await grokAgent(w, d, "nova");
		admin = await novaPage(w);
		const { page } = admin;
		const box = async (agent: string) => {
			await matrixOpen(page);
			return matrixBox(page, `nova/${agent}`, "Art");
		};
		const saved = async (agent: string) =>
			(await agentsListed(w.http))?.nova.find((a) => a.id === agent)?.caps.art;
		for (const agent of ["claude", grok]) {
			assert.equal(await (await box(agent)).isChecked(), false, "off at first");
			for (const on of [true, false]) {
				await (await box(agent)).click();
				await waitFor(
					async () => (await saved(agent)) === on,
					`${agent}'s art cap saved as ${on}`,
				);
				await page.reload();
				await waitFor(
					async () => (await (await box(agent)).isChecked()) === on,
					`${agent}'s Art box shows ${on} after the reload`,
				);
			}
		}
	});

	for (const [what, novaX] of [
		["with its art off", { tickets: true, art: false }],
		["with its tickets off and art on", { tickets: false, art: true }],
	] as const)
		test(`the first agent ${what}: an art ticket goes by the art cap, a feature ticket by the tickets cap [FOX-176 AC3]`, async () => {
			const w = await finishWorld({ order: ["nova", "rho"] });
			const { d, agents } = await gateRunner(w, "nova", [gateAccount("1")]);
			const [x] = agents;
			const rho = await gateRunner(w, "rho", [
				gateAccount("2"),
				gateAccount("3"),
			]);
			const [, z] = rho.agents;
			await agentPut(w.http, "nova", x.id, novaX);
			w.relay.setLimits({ nova: 2, rho: 2 });
			const art = await artReady({ w, d }, "a lamp picture");
			if (novaX.art) await gateRunsOn(w, art, "nova", x);
			else {
				await finishHolds(
					() => finishTicket(w, art).status === "ready",
					"no agent has art on: the ticket waits",
				);
				await agentPut(w.http, "rho", z.id, { tickets: false, art: true });
				await gateRunsOn(w, art, "rho", z);
			}
			const feature = await finishReady(w, "a lamp switch");
			await (novaX.tickets
				? gateRunsOn(w, feature, "nova", x)
				: gateRunsOn(w, feature, "rho", rho.agents[0]));
		});
});

describe("an art draft (FOX-176)", () => {
	test("a planner's ticket draft create --kind art makes an art ticket; the list and the detail show an Art tag; the planner's prompt says when and with what resources [FOX-176 AC2]", async () => {
		const w = await finishWorld({ order: ["nova", "rho"] });
		const { d } = await gateRunner(w, "nova", [gateAccount("1")]);
		const { sessionId } = (await d.request(
			"session.create",
			{ cwd: w.clones.nova, prompt: "Plan a picture", planner: true } as never,
			"nova",
		)) as { sessionId: string };
		const init = await sessionInitLine(w, "nova", sessionId);
		const draft = await kindDraft(init.foxEnv, {
			title: "a portrait of Aria",
			criteria: ["Given the ticket is done, Then assets/aria.png is 1024x1024"],
			kind: "art",
		});
		assert.equal(draft.code, 0, draft.stderr);
		const id = draft.id as number;
		assert.equal(kindOf(finishTicket(w, id)), "art");

		admin = await novaPage(w);
		const { page } = admin;
		await openTicket(page, id);
		const tag = { hasText: /^\s*Art\s*$/ };
		await ticketDetail(page).locator("fox-tag", tag).waitFor({ timeout: 5000 });
		await ticketRow(page, id)
			.locator("fox-tag", tag)
			.waitFor({ timeout: 5000 });

		const { argv } = init;
		const told = argv[argv.indexOf("--append-system-prompt") + 1];
		toldTo(told, "--kind takes art", /--kind\b/, /\bart\b/);
		toldTo(
			told,
			"an art criterion names size, count, path and character or style",
			/\bart\b/,
			/\bsize\b/i,
			/\b(count|how many)\b/i,
			/\bpath\b/i,
			/\bcharacter\b/i,
			/\bstyle\b/i,
		);
	});
});
