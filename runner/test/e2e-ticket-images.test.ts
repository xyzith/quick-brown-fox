/**
 * FOX-97 end to end: images on a ticket. One hub (ticket store in a hub.db
 * file the tests may rewrite behind its back, web build), a NOVA runner with
 * the fake claude (auto-start off: tickets start only when a test starts
 * them), a DeviceClient (the owner's paired device: planners, signing,
 * starts) and the 工單 tab in headless Chromium (fixtures/tickets-ui.ts).
 * Tickets live in one temp repo named by its path.
 *
 * What these tests assume of the feature:
 * - A ticket carries `images: ImageAttachment[]` (shared/src/images.ts) as
 *   TicketStore.get() and GET /admin/api/tickets/:id return it (missing or
 *   [] when it has none); TicketStore.create(spec) and PUT
 *   /admin/api/tickets/:id take an optional `images` in the body; an
 *   over-the-cap list is refused with imageProblem's reason (4xx, `error`).
 * - The stored images are either the doc's `images` or a JSON column
 *   `images` of the tickets table (swapImages writes whichever there is).
 * - `ticket draft create|update … --image N` (repeatable); out of range: a
 *   non-zero exit whose output names "image 2".
 * - The ticket detail shows them as <fox-thumbs> (img.thumb, a click opens
 *   dialog.lightbox); the draft editor (<fox-ticket-form>) has a <fox-attach>
 *   that takes a paste into its Story field, lists the ticket's images with
 *   their "Remove this image" buttons, and Save stores the result.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	AUTH_TYPE,
	canonicalJson,
	generateSigningKey,
	type ImageAttachment,
	type Repo,
	type SessionHistory,
	type SigningKey,
	signEnvelope,
	specHash,
	type Ticket,
} from "@fox/shared";
import type { Page } from "playwright";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import type { DeviceClient } from "../src/devtools/device.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, ownerHeaders } from "./fixtures/access.ts";
import {
	buildWeb,
	closeBrowser,
	pasteImage,
	webDirs,
} from "./fixtures/browser.ts";
import {
	connectDevice,
	sessionInit,
	startHub,
	type TestHub,
} from "./fixtures/hub.ts";
import { noisyPng, png } from "./fixtures/png.mjs";
import {
	button,
	openTicket,
	pairedPage,
	ticketDetail,
	ticketForm,
	ticketToast,
} from "./fixtures/tickets-ui.ts";
import {
	gitRepo,
	runnerCli,
	sleep,
	tamperTicket,
	waitFor,
	withSync,
} from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);

let tmp: string;
let repo: string;
let dbPath: string;
let tickets: TicketStore;
let hub: TestHub | undefined;
let runner: Runner | undefined;
let device: DeviceClient | undefined;
let deviceKey: SigningKey;
let paths: RunnerPaths;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-ticket-images-"));
	repo = withSync(gitRepo(join(tmp, "repo")));
	const repos: Repo[] = [{ name: repo, path: repo }];
	dbPath = join(tmp, "hub.db");
	tickets = new TicketStore(dbPath, undefined, repos);
	const runners = new RunnerStore(":memory:");
	runners.setLimits({ nova: 5, rho: 1 });
	web = await webDirs();
	const built = buildWeb(web);
	hub = await startHub({ web, tickets, runners, repos, log: () => {} });

	paths = { configDir: join(tmp, "config"), stateDir: join(tmp, "state") };
	await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
	await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
	await writeFile(
		join(paths.stateDir, "settings.json"),
		JSON.stringify({ autoStart: false }),
		{ mode: 0o600 },
	);
	deviceKey = await generateSigningKey();
	await writeFile(
		join(paths.configDir, "devices.json"),
		JSON.stringify([
			{ kid: deviceKey.kid, pub: deviceKey.pub, name: "cli", pairedAt: "x" },
		]),
		{ mode: 0o600 },
	);
	const runnerKey = await loadOrCreateRunnerKey(paths.configDir);
	runners.add(runnerKey.pub, "NOVA", "nova");
	runner = new Runner({
		paths,
		hubUrl: `${hub.base}/runner/ws`,
		hubHeaders: async () => ({
			"Cf-Access-Jwt-Assertion": await jwt(
				{ common_name: "fox.access" },
				"aud-runner",
			),
		}),
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: () => {},
		slashProbeTimeoutMs: 1500,
		selfCheckIntervalMs: 60_000,
	});
	await runner.start();
	device = await connectDevice(hub.base, deviceKey, runnerKey.pub);
	await built;
});

after(async () => {
	await closeBrowser();
	device?.close();
	await runner?.stop();
	hub?.made.close();
	hub?.server.close();
	if (tmp) await rm(tmp, { recursive: true, force: true, maxRetries: 5 });
	if (web) await rm(web.distDir, { recursive: true, force: true });
});

const page = pairedPage(
	() => hub?.http ?? "",
	ownerHeaders,
	() => controlSocket(paths),
);

/** A browser test on the paired page: no console or page errors after it. */
const btest = (name: string, fn: (p: Page) => Promise<void>) =>
	test(name, async () => {
		const a = await page();
		a.errors.length = 0;
		await fn(a.page);
		await sleep(100);
		assert.deepEqual(a.errors, []);
	});

const dev = () => device as DeviceClient;

// Test images: 1×1 PNGs padded to distinct sizes, so each is told apart.
const A = png(1000);
const B = png(2000);
const C = png(3000);
const BIG1 = png(300 * 1024);
const BIG2 = png(300 * 1024 + 1);
const att = (b: Buffer): ImageAttachment => ({
	mediaType: "image/png",
	data: b.toString("base64"),
});
const tag = (b: Buffer) => `[圖：image/png ${b.length}B]`;
/** Before FOX-97 the pieces do not exist: do not wait long for them. */
const SHORT = { timeout: 5000 };

/** The stored images of ticket `id`, as their base64 data. */
const storedData = (id: number) =>
	(
		(tickets.get(id) as { images?: ImageAttachment[] } | undefined)?.images ??
		[]
	).map((i) => i.data);
const dataOf = (...bs: Buffer[]) => bs.map((b) => b.toString("base64"));

/** A draft in the test repo with `images`; its id. */
const draft = (title: string, images: Buffer[] = []) =>
	tickets.create(
		{
			title,
			repo,
			story: `As the owner I want ${title}.`,
			acceptance: [`Given ${title}, When I look, Then it is there`],
			weight: "light",
			...(images.length && { images: images.map(att) }),
		},
		"user",
	).id;

/**
 * Rewrites ticket `id`'s stored images in hub.db behind the hub's back:
 * the tickets table's `images` column if it has one, else the doc's.
 */
function swapImages(id: number, images: ImageAttachment[]) {
	const db = new DatabaseSync(dbPath);
	let column = false;
	try {
		column = (
			db.prepare("PRAGMA table_info(tickets)").all() as { name: string }[]
		).some((c) => c.name === "images");
		if (column)
			db.prepare("UPDATE tickets SET images = ? WHERE id = ?").run(
				JSON.stringify(images),
				id,
			);
	} finally {
		db.close();
	}
	if (!column)
		tamperTicket(dbPath, id, (t) => {
			(t as Ticket & { images?: ImageAttachment[] }).images = images;
		});
}

const historyOf = async (sessionId: string) =>
	(
		await dev().request<SessionHistory, "session.history">("session.history", {
			sessionId,
			fromSeq: 0,
		})
	).events.map((e) => e.event as Record<string, unknown>);
/** The session's results' texts, once there are `n`. */
const resultsOf = (sessionId: string, n = 1) =>
	waitFor(
		async () => {
			const r = (await historyOf(sessionId))
				.filter((e) => e.type === "result")
				.map((e) => String(e.result));
			return r.length >= n ? r : undefined;
		},
		`${n} result(s) of ${sessionId}`,
		30_000,
	);
/** The content block types of the session's first user line. */
const firstUserBlocks = async (sessionId: string) => {
	const u = (await historyOf(sessionId)).find(
		(e) => e.type === "user" && !JSON.stringify(e).includes('"tool_result"'),
	);
	const content = (u?.message as { content?: unknown } | undefined)?.content;
	return Array.isArray(content)
		? content.map((c) => (c as { type: string }).type)
		: [typeof content];
};

/** A planner on the test repo whose first message has `images`; its id and env. */
async function plannerWith(prompt: string, images: Buffer[]) {
	const ack = await dev().command(
		"session.create",
		{
			cwd: repo,
			prompt,
			planner: true,
			...(images.length && { images: images.map(att) }),
		},
		10_000,
	);
	assert.equal(ack.ok, true, ack.error ?? "");
	const { sessionId } = ack.result as { sessionId: string };
	const init = await sessionInit(dev(), sessionId);
	await resultsOf(sessionId);
	return { sessionId, env: init.foxEnv };
}

const draftArgs = (title: string) => [
	"ticket",
	"draft",
	"create",
	"--title",
	title,
	"--story",
	`As the owner I want ${title}.`,
	"--criterion",
	`Given ${title}, When I look, Then it is there`,
];

/** The owner's PUT of ticket `id`'s spec with `images`, as the page sends it. */
async function putSpec(id: number, images: ImageAttachment[]) {
	const t = tickets.get(id) as Ticket;
	const res = await fetch(`${hub?.http}/admin/api/tickets/${id}`, {
		method: "PUT",
		headers: {
			...(await ownerHeaders()),
			"X-Fox": "1",
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			title: t.title,
			repo: t.repo,
			story: t.story,
			acceptance: t.acceptance.map((c) => c.text),
			weight: t.weight,
			images,
		}),
	});
	return {
		ok: res.ok,
		error: String(((await res.json()) as { error?: unknown }).error ?? ""),
	};
}

/** 開工 as the page does it; the ack. */
const startTicket = (id: number) =>
	dev().command(
		"session.create",
		{ cwd: repo, prompt: "Start.", ticket: id },
		15_000,
	);

/** 核准 as the page does it: the paired device signs the ticket it sees. */
async function approveTicket(id: number) {
	const t = tickets.get(id) as Ticket;
	tickets.setStatusByUser(id, "ready", undefined, await dev().authorize(t));
}

const detailThumbs = (p: Page) =>
	ticketDetail(p).locator("fox-thumbs img.thumb");
const formAttach = (p: Page) => ticketForm(p).locator("fox-attach");
const formThumbs = (p: Page) => formAttach(p).locator("img.thumb");

/** Opens ticket `id`'s draft editor; resolves once it shows `n` images. */
async function editDraft(p: Page, id: number, n: number) {
	await openTicket(p, id);
	await button(ticketDetail(p), "Edit").click();
	await button(ticketForm(p), "Save").waitFor();
	await formAttach(p).waitFor(SHORT);
	await waitFor(
		async () => (await formThumbs(p).count()) === n,
		`the editor shows ${n} image(s)`,
		5000,
	);
}

describe("images on a ticket (FOX-97)", () => {
	btest(
		"planner attaches the owner's image to a draft with --image 1: the draft stores it, the detail shows its thumbnail, a click opens it big [FOX-97 AC1]",
		async (p) => {
			const planner = await plannerWith("AC1 plan from this screenshot", [A]);
			const r = await runnerCli(planner.env, [
				...draftArgs("AC1 draft with an image"),
				"--image",
				"1",
			]);
			assert.equal(r.code, 0, r.stderr || r.stdout);
			const id = (JSON.parse(r.stdout) as { id: number }).id;
			assert.deepEqual(storedData(id), dataOf(A), "the draft has image 1");

			await openTicket(p, id);
			await detailThumbs(p).first().waitFor(SHORT);
			assert.equal(await detailThumbs(p).count(), 1);
			await detailThumbs(p).click();
			const big = p.locator("dialog.lightbox img");
			await big.waitFor(SHORT);
			assert.equal(
				await big.getAttribute("src"),
				`data:image/png;base64,${A.toString("base64")}`,
			);
			await p.keyboard.press("Escape");
			await big.waitFor({ state: "detached", ...SHORT });
		},
	);

	test("draft update --image 2 when the owner sent only one image (in a later message): fails, says there is no image 2, the draft's images stay [FOX-97 AC2]", async () => {
		const planner = await plannerWith("AC2 let us plan", []);
		const sent = await dev().command("session.send", {
			sessionId: planner.sessionId,
			text: "AC2 here is the screenshot",
			images: [att(A)],
		});
		assert.equal(sent.ok, true, sent.error ?? "");
		await resultsOf(planner.sessionId, 2);
		const made = await runnerCli(planner.env, [
			...draftArgs("AC2 draft"),
			"--image",
			"1",
		]);
		assert.equal(made.code, 0, made.stderr || made.stdout);
		const id = (JSON.parse(made.stdout) as { id: number }).id;
		assert.deepEqual(storedData(id), dataOf(A), "image 1 is the later one");

		const r = await runnerCli(planner.env, [
			"ticket",
			"draft",
			"update",
			String(id),
			"--image",
			"2",
		]);
		const said = `${r.stdout}\n${r.stderr}`;
		assert.notEqual(r.code, 0, said);
		assert.match(said, /image 2\b/i);
		assert.doesNotMatch(said, /unknown|usage/i, "not a flag it does not know");
		assert.deepEqual(storedData(id), dataOf(A), "unchanged");
	});

	btest(
		"draft editor: paste an image and save, then remove another and save; after a reload the ticket has exactly the rest [FOX-97 AC3]",
		async (p) => {
			const id = draft("AC3 editor", [A, B]);
			assert.deepEqual(storedData(id), dataOf(A, B), "made with two images");

			await editDraft(p, id, 2);
			await pasteImage(ticketForm(p).getByLabel("Story"), {
				name: "c.png",
				mimeType: "image/png",
				buffer: C,
			});
			await waitFor(
				async () => (await formThumbs(p).count()) === 3,
				"the pasted image shows",
				5000,
			);
			await button(ticketForm(p), "Save").click();
			await waitFor(
				() => storedData(id).length === 3,
				"saved with three",
				5000,
			);
			// The pasted one is kept as the page's WebP (FOX-159).
			const pastedC = storedData(id)[2];
			assert.match(pastedC, /^UklGR/, "the pasted image is a WebP");
			assert.deepEqual(storedData(id), [...dataOf(A, B), pastedC]);

			await editDraft(p, id, 3);
			await formAttach(p)
				.getByRole("button", { name: "Remove this image" })
				.first()
				.click();
			await waitFor(
				async () => (await formThumbs(p).count()) === 2,
				"one removed",
				5000,
			);
			await button(ticketForm(p), "Save").click();
			await waitFor(() => storedData(id).length === 2, "saved with two", 5000);

			await p.reload();
			await p.locator("nav.tabs").waitFor({ state: "visible" });
			await openTicket(p, id);
			await waitFor(
				async () => (await detailThumbs(p).count()) === 2,
				"two thumbnails after the reload",
				5000,
			);
			assert.deepEqual(
				await detailThumbs(p).evaluateAll((is) =>
					is.map((i) => (i as HTMLImageElement).src.split(",")[1]),
				),
				[...dataOf(B), pastedC],
			);
			assert.deepEqual(storedData(id), [...dataOf(B), pastedC]);
		},
	);

	btest(
		"a draft with an image: more images past the cap (bytes or count) are refused with the reason, in the editor and at the API; the ticket's images stay [FOX-97 AC4]",
		async (p) => {
			const id = draft("AC4 cap", [BIG1]);
			assert.deepEqual(storedData(id), dataOf(BIG1), "made with one image");

			const bytes = await putSpec(id, [att(BIG1), att(BIG2)]);
			assert.equal(bytes.ok, false, "over IMAGE_MAX_BYTES refused");
			assert.match(bytes.error, /Images too large/);
			const many = await putSpec(id, [A, B, C, png(4000), png(5000)].map(att));
			assert.equal(many.ok, false, "over IMAGE_MAX_COUNT refused");
			assert.match(many.error, /At most 4 images/);
			assert.deepEqual(storedData(id), dataOf(BIG1), "unchanged");

			await editDraft(p, id, 1);
			// Noise: over the cap with BIG1 also as the page's WebP (FOX-159).
			await pasteImage(ticketForm(p).getByLabel("Story"), {
				name: "big.png",
				mimeType: "image/png",
				buffer: noisyPng(1000, 1000, 256),
			});
			await ticketToast(p)
				.filter({ hasText: /Images too large/ })
				.waitFor(SHORT);
			assert.equal(await formThumbs(p).count(), 1, "not kept");
			await button(ticketForm(p), "Save").click();
			await ticketDetail(p).waitFor();
			await sleep(300);
			assert.deepEqual(storedData(id), dataOf(BIG1), "still unchanged");
		},
	);

	test("a ticket with an image, approved and started: the ticket session's first message carries it [FOX-97 AC5]", async () => {
		const id = draft("AC5 start with an image", [B]);
		assert.deepEqual(storedData(id), dataOf(B), "made with the image");
		await approveTicket(id);
		const ack = await startTicket(id);
		assert.equal(ack.ok, true, ack.error ?? "");
		const sid = (ack.result as { sessionId: string }).sessionId;
		const [first] = await resultsOf(sid);
		assert.ok(first.endsWith(tag(B)), first);
		assert.ok((await firstUserBlocks(sid)).includes("image"));
		tickets.setStatusByUser(id, "cancelled");
	});

	test("an approved ticket whose image the hub swaps for another: the runner refuses the start (spec and signature differ), the ticket never runs [FOX-97 AC6]", async () => {
		const id = draft("AC6 swapped image", [A]);
		assert.deepEqual(storedData(id), dataOf(A), "made with the image");
		await approveTicket(id);
		swapImages(id, [att(C)]);
		assert.deepEqual(storedData(id), dataOf(C), "the hub now holds another");
		const ack = await startTicket(id);
		assert.equal(ack.ok, false, "refused");
		const t = await waitFor(() => {
			const x = tickets.get(id);
			return x?.status === "blocked" ? x : undefined;
		}, "blocked");
		assert.match(
			t.blocker?.need ?? "",
			/^Spec and signature do not match \(the spec changed after approval\)/,
		);
		assert.deepEqual(t.sessions, [], "no session");
		tickets.setStatusByUser(id, "cancelled");
	});

	test("a ticket without images approved with a grant over the spec hash as it was before images: the grant still holds and it starts [FOX-97 AC7]", async () => {
		const id = draft("AC7 old grant");
		// A doc from before FOX-97: no images field at all.
		tamperTicket(dbPath, id, (t) => {
			delete (t as Ticket & { images?: unknown }).images;
		});
		const t = tickets.get(id) as Ticket;
		const oldHash = createHash("sha256")
			.update(
				canonicalJson({
					title: t.title,
					repo: t.repo,
					story: t.story,
					acceptance: t.acceptance.map((c) => ({ id: c.id, text: c.text })),
					weight: t.weight,
				}),
			)
			.digest("base64url");
		assert.equal(await specHash(t), oldHash, "no images: the same hash");
		const grant = await signEnvelope(deviceKey, AUTH_TYPE, {
			v: 1,
			ticket: id,
			specHash: oldHash,
		});
		tickets.setStatusByUser(id, "ready", undefined, grant);
		const ack = await startTicket(id);
		assert.equal(ack.ok, true, ack.error ?? "");
		const sid = (ack.result as { sessionId: string }).sessionId;
		await waitFor(
			() => tickets.get(id)?.status === "running",
			"running",
			15_000,
		);
		const [first] = await resultsOf(sid);
		assert.doesNotMatch(first, /\[圖：/, "no image block");
		tickets.setStatusByUser(id, "cancelled");
	});
});
