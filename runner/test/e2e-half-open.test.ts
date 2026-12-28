/**
 * FOX-276: links to the hub that are dead while both ends think they are up.
 * Each test its own hub, runner and paired page in headless Chromium, with a
 * proxy on the page's or the runner's link (`fixtures/half-open.ts`), all
 * with the real timings.
 */
import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { closeBrowser } from "./fixtures/browser.ts";
import { noteReplies, noteTurns } from "./fixtures/chat-window.ts";
import {
	type HalfOpenChat,
	HalfOpenLink,
	halfOpenChat,
	MuteLink,
	NO_ANSWER,
	newEndedChat,
	type Phone,
	pageOver,
	phonePage,
	runnerOver,
	within,
} from "./fixtures/half-open.ts";
import { repoRunner, repoSetup, repoTeardown } from "./fixtures/repo-world.ts";
import { sleep } from "./fixtures/util.ts";

const OPTS = { timeout: 150_000 };
/** Past the 30 s a command waits for its answer: an error that comes late is seen too. */
const LATE_MS = 32_000;

before(() => repoSetup("fox-e2e-half-open-", { web: true }));
afterEach(repoTeardown);
after(() => closeBrowser());

const old = noteTurns(3);
const fresh = noteReplies(3, 1001);

/** The page's link is dead: it sent a read nobody got, and thinks it is connected. */
function deadButOpen({ p }: HalfOpenChat, link: HalfOpenLink, sent: number) {
	assert.ok(link.swallowed.toHub > sent, "the read was swallowed");
	assert.equal(p.sockets.length, 1, "the page has its first socket");
	assert.equal(p.socket.isClosed(), false, "and thinks it is open");
}

/** Within 10 s of `from` the page is connected again and shows what came in, with only "Reconnecting…" on its toast. */
async function recovers({ p }: HalfOpenChat, from: number) {
	const took = await within(from, 10_000, async () =>
		(await p.chat.labels()).includes(fresh.labels[2]),
	);
	await p.noReadError(from);
	assert.ok(
		took !== undefined,
		`the new messages show within 10 s; ${await p.toastText(from)}; the page opened ${p.sockets.length} socket(s)`,
	);
	assert.ok(p.sockets.length > 1, "the page reconnected");
	await p.reconnectingCameAndWent(from);
	assert.deepEqual(
		await p.chat.labels(),
		[...old.labels, ...fresh.labels],
		"each message once",
	);
	await sleep(LATE_MS);
	await p.noReadError(from);
	await p.notReloaded();
}

describe("a half-open link to the hub (FOX-276)", () => {
	test(
		"the page's link is half open when it reads the session list: within 10 s it has reconnected and shows the new messages, with only Reconnecting… on its toast [FOX-276 AC1]",
		OPTS,
		async () => {
			let link!: HalfOpenLink;
			const c = await halfOpenChat(old, async (w) => {
				await repoRunner(w);
				link = await HalfOpenLink.start(w);
				return pageOver(w, link.http);
			});
			link.halfOpen();
			await c.writes(fresh);
			const sent = link.swallowed.toHub;
			const read = await c.p.readList();
			await sleep(200);
			deadButOpen(c, link, sent);
			await recovers(c, read);
		},
	);

	for (const stopped of [true, false])
		test(
			`the page goes to the background (${stopped ? "the phone stops it" : "still running"}) right after a read of the list and its link goes half open: within 10 s of coming back it has reconnected and shows the new messages, with no read error [FOX-276 AC2]`,
			OPTS,
			async () => {
				let link!: HalfOpenLink;
				let phone!: Phone;
				const c = await halfOpenChat(old, async (w) => {
					await repoRunner(w);
					link = await HalfOpenLink.start(w);
					const o = await phonePage(w, link.http);
					phone = o.phone;
					return o.page;
				});
				// Dead just before the read, so that the read has no answer.
				link.halfOpen();
				const sent = link.swallowed.toHub;
				await c.p.readList();
				await phone.background(stopped);
				await c.writes(fresh);
				deadButOpen(c, link, sent);
				await sleep(32_000);
				await recovers(c, await phone.foreground());
			},
		);

	test(
		"a runner's link is half open when the page reads the session list: within 30 s the runner has reconnected and the page shows its newest list, with no error [FOX-276 AC3]",
		OPTS,
		async () => {
			let link!: HalfOpenLink;
			const { w, p } = await halfOpenChat(old, async (w) => {
				link = await HalfOpenLink.start(w);
				await runnerOver(w, link.http);
				return pageOver(w, w.http);
			});
			const { made } = link;
			assert.equal(made, 1, "the runner is connected");
			link.halfOpen();
			await newEndedChat(w, "Made meanwhile", fresh);
			const read = await p.readList();
			await sleep(200);
			assert.ok(link.swallowed.fromHub > 0, "the hub's question was swallowed");
			assert.equal(link.made, made, "the runner has not noticed");
			const took = await within(
				read,
				30_000,
				async () => (await p.row("Made meanwhile").count()) === 1,
			);
			await p.noReadError(read);
			assert.ok(
				took !== undefined,
				`the runner's new session shows within 30 s; the runner connected ${link.made} time(s); ${await p.toastText(read)}`,
			);
			assert.ok(link.made > made, "the runner reconnected");
			await sleep(LATE_MS);
			await p.noReadError(read);
			await p.notReloaded();
		},
	);

	test(
		"a runner is online but never answers the read of the list: only after 30 s an error names it, its sessions stay and the page keeps its connection [FOX-276 AC4]",
		OPTS,
		async () => {
			let link!: MuteLink;
			const { w, p, title } = await halfOpenChat(old, async (w) => {
				link = await MuteLink.start(w);
				await runnerOver(w, link.http);
				return pageOver(w, w.http);
			});
			link.mute = true;
			const read = await p.readList();
			const failed = async () =>
				(await p.toasts()).find((t) => t.shown.some((s) => NO_ANSWER.test(s)));
			await within(read, 45_000, async () => (await failed()) !== undefined);
			assert.ok(link.kept > 0, "the runner never saw the read");
			const error = await failed();
			assert.ok(error, "an error shows within 45 s");
			const text = await p.toastText(read);
			assert.ok(
				error.at - read >= 28_000,
				`no error before the runner was silent for 30 s; ${text}`,
			);
			assert.match(error.shown.join("\n"), /NOVA.*no answer to session\.list/);
			assert.equal(await p.row(title).count(), 1, "its session stays listed");
			assert.equal(p.sockets.length, 1, "the page did not reconnect");
			assert.equal(p.socket.isClosed(), false, "its connection is still up");
			assert.doesNotMatch(text, /Reconnecting/);
			assert.equal(
				w.relay.runnerState("nova").online,
				true,
				"the runner is online",
			);
		},
	);

	test(
		"a long chat opens over a slow link, though its history takes longer than the check of the link",
		OPTS,
		async () => {
			let link!: HalfOpenLink;
			const { w, p } = await halfOpenChat(old, async (w) => {
				await repoRunner(w);
				link = await HalfOpenLink.start(w);
				return pageOver(w, link.http);
			});
			const long = noteReplies(200, 2001);
			await newEndedChat(w, "Long chat", long);
			const read = await p.readList();
			await p.row("Long chat").waitFor();
			link.speed.fromHub = 20_000;
			await p.row("Long chat").click();
			const took = await within(read, 80_000, async () =>
				(await p.chat.labels()).includes(long.labels[199]),
			);
			assert.ok(
				took !== undefined,
				`the chat shows; the page opened ${p.sockets.length} socket(s)`,
			);
			await p.noReadError(read);
		},
	);

	test(
		"a read during a big upload over a slow link does not make the page reconnect",
		OPTS,
		async () => {
			let link!: HalfOpenLink;
			const { p } = await halfOpenChat(old, async (w) => {
				await repoRunner(w);
				link = await HalfOpenLink.start(w);
				return pageOver(w, link.http);
			});
			link.speed.toHub = 40_000;
			const box = p.chat.pane.locator(".composer textarea");
			await box.fill("x".repeat(600_000));
			await box.press("Control+Enter");
			await sleep(500);
			await p.readList();
			// About 15 s for the upload, and only then the answer to the check.
			await sleep(18_000);
			assert.equal(p.sockets.length, 1, "the page did not reconnect");
			assert.equal(p.socket.isClosed(), false, "its connection is still up");
		},
	);
});
