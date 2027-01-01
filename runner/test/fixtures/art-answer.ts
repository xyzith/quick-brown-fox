/**
 * FOX-218: the owner answers an art ticket's candidates on the page, and what
 * the session gets. The session is a real ticket session of the fake claude
 * with no script: the tests run its `ticket blocker` themselves.
 *
 * The names these tests choose for the feature are all in ANSWER and COMPARE.
 */
import assert from "node:assert/strict";
import { copyFile, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ImageAttachment, TicketKind } from "@fox/shared";
import type { Locator, Page } from "playwright";
import { controlSocket } from "../../src/paths.ts";
import { gateAccount, gateRunner } from "./agent-gates.ts";
import { agentPage, agentPut } from "./agents.ts";
import { type ArtWorld, artBlocked, artWorld } from "./art.ts";
import { ART_COLORS } from "./art-script.mjs";
import type { AdminPage } from "./browser.ts";
import { type FinishWorld, finishHolds, finishTicket } from "./finish-world.ts";
import { phaseDocsOf, reviewPhaseText } from "./phase-docs.ts";
import { noisyPng } from "./png.mjs";
import {
	answerReady,
	reassignTo,
	runningOn,
	sessionInitLine,
	sessionOut,
	stopRunner,
} from "./reassign.ts";
import { button, openTicket, ticketDetail } from "./tickets-ui.ts";
import { jsonLines } from "./turns.ts";
import { runnerCli, waitFor } from "./util.ts";

/** Accessible names on the page. */
export const ANSWER = {
	/** The one multi-line box: what to change, why none, or a free answer. */
	box: "Your answer",
	/** The three actions (buttons). */
	final: "Use this one",
	change: "Change this one",
	redraw: "None of these, redraw",
	/** Sends the box as it is (button). */
	free: "Send answer",
	/** The radio that picks candidate `n`. */
	pick: (n: number) => `Image ${n}`,
};
/** `ticket blocker`'s option for a picture shown only to compare with. */
export const COMPARE = "--compare";

type Rgb = [number, number, number];
/** Candidates 1..4. */
export const CANDIDATES: Rgb[] = ART_COLORS;
/** The picture the owner attaches to the answer. */
export const MAGENTA: Rgb = [224, 32, 224];
/** The ticket's own reference image. */
export const CYAN: Rgb = [0, 200, 200];

const picture = (color: Rgb) => noisyPng(96, 96, 8, 1, color);
export const pictureImage = (color: Rgb): ImageAttachment => ({
	mediaType: "image/png",
	data: picture(color).toString("base64"),
});
/** The owner's picture as a file to paste or choose. */
export const ownerFile = () => ({
	name: "reference.png",
	mimeType: "image/png",
	buffer: picture(MAGENTA),
});

/** A number no candidate has, so it cannot pass for a pick. */
export const ROUND = "Round 7: a brass lamp";

export interface AnswerTicket {
	a: ArtWorld;
	id: number;
	sid: string;
	env: Record<string, string>;
}

/** A running ticket whose session waits for the test to run its CLI. */
export async function answerTicket(
	o: { kind?: TicketKind; images?: Rgb[] } = {},
): Promise<AnswerTicket> {
	const a = await artWorld();
	const kind = o.kind ?? "art";
	if (kind !== "art")
		await agentPut(a.w.http, "nova", a.agent, { tickets: true });
	const { id } = a.w.tickets.create(
		{
			title: "a brass lamp",
			repo: "fox",
			story: "As the owner, I want a brass lamp.",
			acceptance: ["Given the ticket is done, Then assets/lamp.png is there"],
			kind,
			images: (o.images ?? []).map(pictureImage),
		},
		"user",
	);
	await answerReady(a.w, a.d.key, id);
	const sid = await runningOn(a.w, id, "nova");
	const env = (await sessionInitLine(a.w, "nova", sid)).foxEnv;
	return { a, id, sid, env };
}

/** The session stops on blocker `where` with the pictures `flags` name. */
export async function blockWith(
	t: AnswerTicket,
	flags: string[],
	where = ROUND,
) {
	const r = await runnerCli(t.env, [
		"ticket",
		"blocker",
		"--where",
		where,
		"--need",
		"Say which lamp.",
		...flags,
	]);
	assert.equal(r.code, 0, `ticket blocker: ${r.stderr}`);
	await artBlocked(t.a, t.id, where);
}

/** The session stops on a blocker with these pictures, as `ticket blocker`. */
export async function answerBlock(
	t: AnswerTicket,
	o: { where?: string; images?: Rgb[]; compare?: Rgb[] } = {},
) {
	const files = async (flag: string, colors: Rgb[]) => {
		const args: string[] = [];
		for (const [i, c] of colors.entries()) {
			const file = join(t.a.w.dir, `shown${flag}-${i + 1}.png`);
			await writeFile(file, picture(c));
			args.push(flag, file);
		}
		return args;
	};
	const flags = [
		...(await files("--image", o.images ?? [])),
		...(await files(COMPARE, o.compare ?? [])),
	];
	await blockWith(t, flags, o.where);
}

/** The page, paired with NOVA, on ticket `t`. */
export async function answerPage(t: AnswerTicket): Promise<AdminPage> {
	const { w } = t.a;
	const admin = await agentPage(w.http, controlSocket(w.paths.nova), "nova");
	await openTicket(admin.page, t.id);
	return admin;
}

const SHORT = { timeout: 5000 };
export const answerBox = (page: Page) =>
	ticketDetail(page).getByRole("textbox", { name: ANSWER.box, exact: true });
export const answerWrite = (page: Page, text: string) =>
	answerBox(page).fill(text, SHORT);
export const answerPick = (page: Page, n: number) =>
	ticketDetail(page)
		.getByRole("radio", { name: ANSWER.pick(n), exact: true })
		.check(SHORT);
export const answerPress = (page: Page, name: string) =>
	button(ticketDetail(page), name).click(SHORT);

/** `name` cannot be sent now: its button is off, or a press sends nothing. */
export async function answerRefused(
	t: AnswerTicket,
	page: Page,
	name: string,
	why: string,
) {
	const b = button(ticketDetail(page), name);
	await b.waitFor(SHORT);
	if (await b.isEnabled()) await b.click(SHORT);
	await finishHolds(
		() => finishTicket(t.a.w, t.id).status === "blocked",
		`"${name}" is not sent: ${why}`,
	);
}

interface Received {
	/** The whole message. */
	text: string;
	/** The owner's answer in it. */
	answer: string;
	images: ImageAttachment[];
}

type Block = {
	type: string;
	text?: string;
	source?: { media_type: string; data: string };
};

/** The messages session `sid` got (fake claude replays each), oldest first. */
async function messages(w: FinishWorld, role: string, sid: string) {
	const lines = jsonLines(await sessionOut(w, role, sid)) as {
		type?: string;
		message?: { content?: Block[] };
	}[];
	return lines
		.filter((l) => l.type === "user")
		.map((l) => l.message?.content ?? [])
		.filter((c) => Array.isArray(c) && c.some((b) => b.type === "text"));
}

/** Message `n` (from 1) that session `sid` got. */
export async function answerReceived(
	w: FinishWorld,
	role: string,
	sid: string,
	n: number,
): Promise<Received> {
	const content = await waitFor(
		async () => (await messages(w, role, sid))[n - 1],
		`message ${n} of ${sid} on ${role}`,
	);
	const text = content.map((b) => b.text ?? "").join("");
	return {
		text,
		answer:
			/The owner's note when approving:\n([\s\S]*?)\n\nTicket log \(/.exec(
				text,
			)?.[1] ?? "",
		images: content.flatMap((b) =>
			b.type === "image" && b.source
				? [{ mediaType: b.source.media_type, data: b.source.data }]
				: [],
		),
	};
}

/** The ticket is unblocked, and its same session got the answer. */
export async function answerSent(t: AnswerTicket): Promise<Received> {
	await waitFor(
		() => finishTicket(t.a.w, t.id).status === "running",
		"the ticket goes on",
	);
	assert.equal(finishTicket(t.a.w, t.id).sessions.at(-1), t.sid);
	return answerReceived(t.a.w, "nova", t.sid, 2);
}

/**
 * The answer names the round, holds the owner's text as written, and what is
 * left of it (Quick Brown Fox's own words) matches every one of `means`.
 */
export function answerSays(r: Received, owner: string, ...means: RegExp[]) {
	assert.match(r.answer, /\bRound 7\b/i, "names the round");
	assert.ok(r.answer.includes(owner), `the owner's text in: ${r.answer}`);
	const own = r.answer
		.replace(owner, "")
		.replace(/\bRound 7\b(: a brass lamp)?/gi, "");
	for (const m of means) assert.match(own, m);
	return own;
}

/** The mean colour of an image's middle, decoded by the page's browser. */
function meanColor(page: Page, i: ImageAttachment): Promise<number[]> {
	return page.evaluate(async ({ mediaType, data }) => {
		const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
		const bitmap = await createImageBitmap(
			new Blob([bytes], { type: mediaType }),
		);
		const g = new OffscreenCanvas(16, 16).getContext("2d");
		if (!g) throw new Error("no 2d context");
		g.drawImage(bitmap, 0, 0, 16, 16);
		const px = g.getImageData(4, 4, 8, 8).data;
		return [0, 1, 2].map(
			(c) => px.reduce((n, v, k) => (k % 4 === c ? n + v : n), 0) / 64,
		);
	}, i);
}

const isColor = (mean: number[], want: Rgb) =>
	want.every((v, c) => Math.abs(v - mean[c]) < 40);

/** How many of `images` are the picture of colour `want`. */
export async function answerCount(
	page: Page,
	images: ImageAttachment[],
	want: Rgb,
) {
	const means = await Promise.all(images.map((i) => meanColor(page, i)));
	return means.filter((m) => isColor(m, want)).length;
}

/** The images `imgs` show now, whatever their URL. */
export const answerShown = (imgs: Locator): Promise<ImageAttachment[]> =>
	imgs.evaluateAll((els) =>
		Promise.all(
			els.map(async (el) => {
				// One of its own: a playing animation changes its src during a decode.
				const i = new Image();
				i.src = (el as HTMLImageElement).src;
				await i.decode();
				const c = new OffscreenCanvas(i.naturalWidth, i.naturalHeight);
				c.getContext("2d")?.drawImage(i, 0, 0);
				const png = new Uint8Array(
					await (await c.convertToBlob({ type: "image/png" })).arrayBuffer(),
				);
				return {
					mediaType: "image/png",
					data: btoa(Array.from(png, (b) => String.fromCharCode(b)).join("")),
				};
			}),
		),
	);

/** The images in a session's $FOX_ART_DIR/reference. */
export async function answerOnDisk(
	w: FinishWorld,
	role: string,
	sid: string,
): Promise<ImageAttachment[]> {
	const env = (await sessionInitLine(w, role, sid)).foxEnv;
	const dir = join(env.FOX_ART_DIR, "reference");
	const files = (await readdir(dir).catch(() => [])).sort();
	return Promise.all(
		files.map(async (f) => ({
			mediaType: `image/${f.split(".").at(-1)}`,
			data: (await readFile(join(dir, f))).toString("base64"),
		})),
	);
}

/**
 * NOVA is gone and the owner moves the ticket, stopped on another blocker, to
 * the Rho (which knows the same devices): the brand-new session there.
 */
export async function answerTakeover(t: AnswerTicket): Promise<string> {
	const { w, d } = t.a;
	await answerBlock(t, { where: "Round 8: a brass lamp" });
	await stopRunner(w, "nova");
	await answerReady(w, d.key, t.id, "Go on.");
	await copyFile(
		join(w.paths.nova.configDir, "devices.json"),
		join(w.paths.rho.configDir, "devices.json"),
	);
	await gateRunner(w, "rho", [gateAccount("2")]);
	await agentPut(w.http, "rho", "claude", { art: true, tickets: false });
	const r = await reassignTo(w, d.key, t.id, "rho");
	assert.equal(r.status, 200, r.error ?? "");
	const sid = await runningOn(w, t.id, "rho");
	assert.notEqual(sid, t.sid);
	return sid;
}

/** The review document the ticket's session was given. */
export async function answerReviewDoc(t: AnswerTicket): Promise<string> {
	const { argv } = await sessionInitLine(t.a.w, "nova", t.sid);
	const told = argv[argv.indexOf("--append-system-prompt") + 1];
	return reviewPhaseText(phaseDocsOf(argv, told));
}
