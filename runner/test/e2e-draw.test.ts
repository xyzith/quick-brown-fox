/**
 * FOX-217: `ticket draw`: an art ticket's session on a claude agent has the
 * runner's Grok agent with Draw on make a picture; why it cannot; and who may
 * not use it. Helpers: fixtures/draw.ts.
 */
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, before, describe, test } from "node:test";
import { gateChat, gateShut } from "./fixtures/agent-gates.ts";
import { agentApi, agentPut, agentViews } from "./fixtures/agents.ts";
import { type ArtWorld, artProgress } from "./fixtures/art.ts";
import {
	drawAgent,
	drawReferences,
	drawTicket,
	drawWorld,
	fakeDraws,
	isPicture,
	picturesIn,
	ticketDraw,
} from "./fixtures/draw.ts";
import {
	finishReady,
	finishSetup,
	finishTeardown,
	finishTicket,
} from "./fixtures/finish-world.ts";
import { grokHome } from "./fixtures/grok.ts";
import { runningOn, sessionInitLine } from "./fixtures/reassign.ts";
import { waitFor } from "./fixtures/util.ts";

const PROMPT = `A brass lamp, "old" style; it's 60% rust & $HOME \`x\` \\n stays.
  第二行：燈罩是綠色的，「不要」尖齒。

IMAGE of <lamp> --out other.png`;

before(() => finishSetup("fox-e2e-draw-"));
afterEach(() => finishTeardown());

/** The ticket's progress events that name `agent`. */
const drawnBy = (a: ArtWorld, id: number, agent: string) =>
	artProgress(a.w, id).filter((t) =>
		new RegExp(`(?<![\\w-])${agent}(?![\\w-])`).test(t),
	);

/** Uses up the quota of NOVA's Grok agent `agent` for three hours. */
async function useUp({ d }: ArtWorld, agent: string) {
	const at = `${new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 19)}Z`;
	await gateChat(
		d,
		"nova",
		agent,
		`FAIL usage_limit_reached: You have hit your usage limit. Resets at ${at}`,
	);
	await gateShut(d, "nova", agent);
}

describe("ticket draw in an art ticket (FOX-217)", () => {
	test("on a claude agent: the Grok agent with Art off and Draw on gets the prompt as written and both reference images in order, the picture is at --out in the art folder, and the ticket names who drew it [FOX-217 AC1]", async () => {
		const a = await drawWorld();
		const grok = await drawAgent(a, true);
		const { id, env, dir } = await drawTicket(a);
		assert.equal(finishTicket(a.w, id).agent, "claude");
		const { files, data } = await drawReferences(a.w.dir);
		const r = await ticketDraw(env, [
			"--prompt",
			PROMPT,
			...files.flatMap((f) => ["--image", f]),
			"--out",
			"lamp.png",
		]);
		assert.equal(r.code, 0, r.stderr);
		assert.equal((JSON.parse(r.stdout) as { agent?: string }).agent, grok);
		assert.deepEqual(await fakeDraws(a.w, grok), [
			{ tool: "image_edit", prompt: PROMPT, images: data },
		]);
		await isPicture(join(dir, "lamp.png"));
		await waitFor(
			() => drawnBy(a, id, grok).length === 1,
			`a progress event naming ${grok}`,
			5000,
		);
	});

	test("--prompt - takes the prompt from stdin, and without --image nothing but the prompt is given [FOX-217 AC1]", async () => {
		const a = await drawWorld();
		const grok = await drawAgent(a, true);
		const { env, dir } = await drawTicket(a);
		const r = await ticketDraw(
			env,
			["--prompt", "-", "--out", "round-1/1.png"],
			PROMPT,
		);
		assert.equal(r.code, 0, r.stderr);
		assert.deepEqual(await fakeDraws(a.w, grok), [
			{ tool: "image_gen", prompt: PROMPT, images: [] },
		]);
		await isPicture(join(dir, "round-1", "1.png"));
	});

	test("two agents with Draw on: the first in the owner's order draws, and the next one once that one's quota is used up [FOX-217 AC1]", async () => {
		const a = await drawWorld();
		const added = await drawAgent(a, true, { user_id: "user-1" });
		const first = await drawAgent(a, true, { user_id: "user-2" });
		const put = await agentApi(a.w.http, "PUT", "/runners/agent-order", {
			order: [first, added, "claude"].map((agent) => ({
				runner: "nova",
				agent,
			})),
		});
		assert.equal(put.status, 200, put.json.error ?? "");
		const { id, env } = await drawTicket(a);
		const draw = async (out: string) => {
			const r = await ticketDraw(env, ["--prompt", "a lamp", "--out", out]);
			assert.equal(r.code, 0, r.stderr);
			return (JSON.parse(r.stdout) as { agent?: string }).agent;
		};
		assert.equal(await draw("1.png"), first);
		await useUp(a, first);
		assert.equal(await draw("2.png"), added);
		for (const agent of [first, added])
			await waitFor(
				() => drawnBy(a, id, agent).length === 1,
				`a progress event naming ${agent}`,
				5000,
			);
	});
});

describe("ticket draw with no agent to draw (FOX-217)", () => {
	const NOT_LOGGED_IN = /not logged in/i;
	const QUOTA = /quota/i;

	/** The draw fails, says `why` and none of `not`, and makes no file. */
	async function refused(a: ArtWorld, why: RegExp[], not: RegExp[]) {
		const { env, dir } = await drawTicket(a);
		const before = await picturesIn(dir);
		const r = await ticketDraw(env, [
			"--prompt",
			"a lamp",
			"--out",
			"lamp.png",
		]);
		assert.notEqual(r.code, 0, "it fails");
		for (const re of why) assert.match(r.stderr, re);
		for (const re of not) assert.doesNotMatch(r.stderr, re);
		assert.deepEqual(await picturesIn(dir), before, "no file made");
	}

	test("no agent of the runner has Draw on: the command fails and says so, and makes no file [FOX-217 AC2]", async () => {
		const a = await drawWorld();
		const grok = await drawAgent(a, false);
		await refused(a, [/\bno agent\b/i, /\bDraw\b/], [NOT_LOGGED_IN, QUOTA]);
		assert.deepEqual(await fakeDraws(a.w, grok), []);
	});

	test("the agent with Draw on is not logged in: the command fails and says so, and makes no file [FOX-217 AC2]", async () => {
		const a = await drawWorld();
		const grok = await drawAgent(a, true);
		await rm(join(grokHome(a.w, "nova", grok), "auth.json"));
		await waitFor(
			() =>
				agentViews(a.d, "nova")?.find((v) => v.id === grok)?.claude
					?.loggedIn === false,
			`${grok} logged out`,
			5000,
		);
		await refused(a, [NOT_LOGGED_IN], [QUOTA]);
	});

	test("the quota of the agent with Draw on is used up: the command fails and says so, and makes no file [FOX-217 AC2]", async () => {
		const a = await drawWorld();
		const grok = await drawAgent(a, true);
		await useUp(a, grok);
		await refused(a, [QUOTA], [NOT_LOGGED_IN]);
		assert.deepEqual(await fakeDraws(a.w, grok), []);
	});
});

describe("ticket draw outside an art ticket (FOX-217)", () => {
	test("a feature ticket's session is refused: only art tickets can use it [FOX-217 AC3]", async () => {
		const a = await drawWorld();
		const grok = await drawAgent(a, true);
		await agentPut(a.w.http, "nova", "claude", { tickets: true });
		const id = await finishReady(a.w, "a lamp switch");
		const sid = await runningOn(a.w, id, "nova");
		const { foxEnv } = await sessionInitLine(a.w, "nova", sid);
		const r = await ticketDraw(foxEnv, [
			"--prompt",
			"a lamp",
			"--out",
			"lamp.png",
		]);
		assert.notEqual(r.code, 0, "it fails");
		assert.match(r.stderr, /\bonly\b.*\bart tickets?\b|\bart tickets? only\b/i);
		assert.deepEqual(await fakeDraws(a.w, grok), [], "nothing drawn");
	});
});
