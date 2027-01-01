/**
 * FOX-340: the pictures of a blocker have addresses of their own. The browser
 * keeps them, the ticket's detail and the answers to its writes do not hold
 * them, a request without a login gets none, and the hub drops them once the
 * ticket is done or cancelled.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import type { Page, Response } from "playwright";
import { ownerHeaders } from "./fixtures/access.ts";
import {
	bigCells,
	bigClose,
	bigNow,
	bigOpen,
	type Cell,
	cellsFlag,
	pictureBytes,
	pictureFiles,
	picturePngs,
	picturesStored,
} from "./fixtures/animation-pictures.ts";
import {
	ANSWER,
	type AnswerTicket,
	answerBox,
	answerCount,
	answerPage,
	answerPick,
	answerPress,
	answerSent,
	answerShown,
	answerTicket,
	answerWrite,
	blockWith,
	COMPARE,
	MAGENTA,
	ownerFile,
} from "./fixtures/art-answer.ts";
import {
	artifactAccept,
	artifactAdd,
	artifactCard,
	artifactCommit,
	artifactCount,
	artifactFile,
	artifactHandIn,
	artifactReload,
	GREEN,
} from "./fixtures/artifacts.ts";
import {
	type AdminPage,
	closeBrowser,
	pasteImage,
} from "./fixtures/browser.ts";
import { cancelByOwner, cleanupLogged } from "./fixtures/cancel-cleanup.ts";
import {
	finishSetup,
	finishTeardown,
	finishTicket,
} from "./fixtures/finish-world.ts";
import { openTicket, ticketDetail } from "./fixtures/tickets-ui.ts";
import { waitFor } from "./fixtures/util.ts";

/** One animated candidate, one still one and one to compare with. */
const CELLS: Cell[] = [0, 1, 2, 3, 2, 1].map((picture) => ({
	picture,
	ms: 100,
}));

let admin: AdminPage | undefined;

before(() => finishSetup("fox-e2e-blocker-pictures-", { web: true }));
afterEach(async () => {
	await admin?.context.close().catch(() => {});
	admin = undefined;
	await finishTeardown();
});
after(() => closeBrowser());

/** Stops on those three pictures; round `n` has other ones than round 0. */
async function blocked(t: AnswerTicket, n = 0, where?: string) {
	const pngs = picturePngs(6, 280, 400, 20, n * 6);
	const files = await pictureFiles(t, `round-${n}`, pngs);
	await blockWith(
		t,
		[
			"--image",
			cellsFlag(files, CELLS),
			"--image",
			files[4] as string,
			COMPARE,
			files[5] as string,
		],
		where,
	);
}

/** The addresses of the blocker's different pictures, from the page's big ones. */
async function addresses(page: Page): Promise<string[]> {
	const srcs = new Set<string>();
	for (const [name, cells] of [
		["Image 1", CELLS.length],
		["Image 2", 0],
		["Comparison 1", 0],
	] as const) {
		const thumb = ticketDetail(page).getByRole("img", { name, exact: true });
		const big = await bigOpen(page, thumb);
		for (const p of cells ? await bigCells(big, cells) : [await bigNow(big)])
			srcs.add(p.src);
		await bigClose(page, big);
	}
	assert.equal(srcs.size, 6, "six different pictures, a repeated one once");
	return [...srcs];
}

const bytesOf = async (srcs: string[]) => {
	const headers = await ownerHeaders();
	return Promise.all(srcs.map((s) => pictureBytes(s, headers)));
};

/** Fails when a picture is inside the page's data instead of at a URL of the hub. */
function assertOwnUrls(t: AnswerTicket, srcs: string[]) {
	assert.deepEqual(
		srcs
			.filter((s) => !s.startsWith(`${t.a.w.http}/`))
			.map((s) => s.slice(0, 40)),
		[],
		"pictures without a URL of their own on the hub",
	);
}

const detailPath = (t: AnswerTicket) => `/admin/api/tickets/${t.id}`;

/** How many of the pictures `text` holds, as base64. */
const heldIn = (text: string, pictures: Buffer[]) =>
	pictures.filter((p) => text.includes(p.toString("base64"))).length;

/** Bytes the browser took from the network for each address, from now on. */
async function transfers(page: Page) {
	const cdp = await page.context().newCDPSession(page);
	const urls = new Map<string, string>();
	const got = new Map<string, number>();
	cdp.on("Network.requestWillBeSent", (e) => {
		urls.set(e.requestId, e.request.url);
	});
	cdp.on("Network.loadingFinished", (e) => {
		const url = urls.get(e.requestId);
		if (url) got.set(url, (got.get(url) ?? 0) + e.encodedDataLength);
	});
	await cdp.send("Network.enable");
	return got;
}

describe("the addresses of a blocker's pictures (FOX-340)", () => {
	test("the owner answers a blocker already looked at: no candidate picture is downloaded again, and neither the ticket nor the answers to writes hold one [FOX-340 AC3]", async () => {
		const t = await answerTicket();
		await blocked(t);
		admin = await answerPage(t);
		const { page } = admin;
		const srcs = await addresses(page);
		const pictures = await bytesOf(srcs);

		// While blocked: the ticket as read, and the answer to another write.
		const headers = { ...(await ownerHeaders()), "X-Fox": "1" };
		const url = t.a.w.http + detailPath(t);
		const read = await fetch(url, { headers });
		assert.equal(read.status, 200);
		assert.equal(
			heldIn(await read.text(), pictures),
			0,
			"candidate pictures in the ticket detail",
		);
		const write = await fetch(`${url}/priority`, {
			method: "POST",
			headers: { ...headers, "Content-Type": "application/json" },
			body: JSON.stringify({ priority: "high" }),
		});
		assert.equal(write.status, 200);
		assert.equal(
			heldIn(await write.text(), pictures),
			0,
			"candidate pictures in the answer to a write",
		);
		assertOwnUrls(t, srcs);

		// The page opened anew takes them from the browser's cache too.
		const got = await transfers(page);
		await page.reload();
		await openTicket(page, t.id);
		await addresses(page);
		await answerPick(page, 1);
		await answerWrite(page, "A darker shade.");
		const bodies: Promise<string>[] = [];
		let reads = 0;
		let answered = false;
		const onResponse = (r: Response) => {
			const { pathname } = new URL(r.url());
			if (pathname === `${detailPath(t)}/status`) {
				answered = true;
				bodies.push(r.text());
			} else if (pathname === detailPath(t) && answered) {
				reads++;
				bodies.push(r.text());
			}
		};
		page.on("response", onResponse);
		await answerPress(page, ANSWER.change);
		await answerSent(t);
		await waitFor(() => reads > 0, "the page reads the ticket again");
		// A later read could still be under way when the page closes.
		page.off("response", onResponse);
		for (const text of await Promise.all(bodies))
			assert.equal(heldIn(text, pictures), 0, "pictures after the answer");
		const again = srcs.filter(
			(s, k) => (got.get(s) ?? 0) >= (pictures[k] as Buffer).length,
		);
		assert.deepEqual(again, [], "pictures downloaded again");
	});

	test("without a login a candidate picture's address is refused as the ticket's detail is [FOX-340 AC4]", async () => {
		const t = await answerTicket();
		await blocked(t);
		admin = await answerPage(t);
		const srcs = await addresses(admin.page);
		assertOwnUrls(t, srcs);
		const pictures = await bytesOf(srcs);
		assert.ok(
			pictures.every((p) => p.subarray(8, 12).toString() === "WEBP"),
			"the owner gets the pictures there",
		);
		const refusal = async (url: string) => {
			const r = await fetch(url, { redirect: "manual" });
			return { status: r.status, body: await r.text() };
		};
		const want = await refusal(t.a.w.http + detailPath(t));
		assert.ok(want.status >= 400, `the detail is refused: ${want.status}`);
		for (const s of srcs) assert.deepEqual(await refusal(s), want, s);
	});
});

/** A running ticket with an artifact picture, and an answer with the owner's picture to its candidates. */
async function answered() {
	const t = await answerTicket();
	const lamp = await artifactFile(t, "assets/lamp.png", GREEN);
	await artifactAdd(t, "Brass lamp", "assets/lamp.png", "--image", lamp);
	await blocked(t);
	admin = await answerPage(t);
	const { page } = admin;
	const srcs = await addresses(page);
	const pictures = await bytesOf(srcs);
	assert.equal(picturesStored(t.a.w, pictures), 6, "stored while blocked");
	await answerPick(page, 1);
	await answerWrite(page, "Like this one.");
	await pasteImage(answerBox(page), ownerFile());
	await waitFor(
		async () => (await ownerPictures(page)) > 0,
		"the pasted picture shows in the form",
		5000,
	);
	await answerPress(page, ANSWER.change);
	await answerSent(t);
	return { t, page, srcs, pictures };
}

const ownerPictures = async (page: Page) =>
	answerCount(
		page,
		await answerShown(ticketDetail(page).locator("img")),
		MAGENTA,
	);

/** The hub has none of the candidates left; the artifact's and the owner's pictures show. */
async function onlyKept(
	t: AnswerTicket,
	page: Page,
	srcs: string[],
	pictures: Buffer[],
) {
	assert.equal(
		picturesStored(t.a.w, pictures),
		0,
		"candidate pictures still in the hub's database",
	);
	const headers = await ownerHeaders();
	for (const s of srcs)
		assert.equal((await fetch(s, { headers })).status, 404, s);
	await artifactReload(page, t.id);
	await artifactCard(page).waitFor({ timeout: 5000 });
	assert.equal(await artifactCount(page, artifactCard(page), GREEN), 1);
	assert.equal(await ownerPictures(page), 1, "the picture of the answer");
}

describe("a finished ticket's candidate pictures (FOX-340)", () => {
	test("done: the hub no longer stores them; the artifact's and the answer's pictures still show [FOX-340 AC5]", async () => {
		const { t, page, srcs, pictures } = await answered();
		await artifactCommit(t);
		const r = await artifactHandIn(t);
		assert.equal(r.code, 0, `ticket status review: ${r.stderr}`);
		await artifactAccept(t, t.id);
		await onlyKept(t, page, srcs, pictures);
	});

	test("cancelled on a second round of candidates: the hub stores neither round; the artifact's and the answer's pictures still show [FOX-340 AC5]", async () => {
		const { t, page, srcs, pictures } = await answered();
		await blocked(t, 1, "Round 8: a brass lamp");
		await openTicket(page, t.id);
		await waitFor(
			async () => (await ticketDetail(page).textContent())?.includes("Round 8"),
			"the page shows the second round",
		);
		const later = await addresses(page);
		const second = await bytesOf(later);
		assert.equal(picturesStored(t.a.w, second), 6, "stored while blocked");
		await cancelByOwner(t.a.w, t.id);
		await cleanupLogged(t.a.w, t.id);
		assert.equal(finishTicket(t.a.w, t.id).status, "cancelled");
		await onlyKept(t, page, [...srcs, ...later], [...pictures, ...second]);
	});
});
