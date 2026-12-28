/**
 * The weekly check (FOX-261) as its e2e tests drive it, on the
 * `repo-runners.ts` world (repos `fox` and `win-app`, a hub clock) with only
 * NOVA running. Every name the ticket does not give (labels, selectors, the
 * hub's frame, the runner's clock option) is guessed here and nowhere else;
 * each guess says "Assumed". The tests read the results on the page, so no
 * table or API path is needed.
 *
 * Importing this pins the process (hub, runner, Chromium) to UTC: weekdays
 * and "a week later" then hold in any time zone and over any DST change.
 */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	type Envelope,
	generateSigningKey,
	importPublicKey,
	isEnvelope,
	signEnvelope,
	verifySignature,
} from "@fox/shared";
import type { Locator, Page } from "playwright";
import type { DeviceClient } from "../../src/devtools/device.ts";
import { listedOn } from "./cancel-cleanup.ts";
import { conceptSession } from "./concepts.ts";
import {
	RR_REPOS,
	type RrWorld,
	rrDevice,
	rrPage,
	rrPath,
	rrRunner,
	rrTab,
	rrWorld,
} from "./repo-runners.ts";
import type { RepoWorld } from "./repo-world.ts";
import { button } from "./tickets-ui.ts";
import { sleep, waitFor } from "./util.ts";

process.env.TZ = "UTC";

export const WK_MINUTE = 60_000;
export const WK_DAY = 86_400_000;
export const WK_WEEK = 7 * WK_DAY;
const STEP = 10_000;
const SHORT = { timeout: STEP };
const DAYS = [
	"Sunday",
	"Monday",
	"Tuesday",
	"Wednesday",
	"Thursday",
	"Friday",
	"Saturday",
];

// World

export interface WeeklyWorld {
	w: RrWorld;
	d: DeviceClient;
	page: Page;
}

/**
 * NOVA online. Assumed seam: Runner option `now`, the clock its own "not more
 * often than weekly" limit reads; it follows the hub's skew here.
 */
export const weeklyRunnerUp = (w: RrWorld) =>
	rrRunner(w, "nova", { now: () => Date.now() + w.skew });

/** World, NOVA (auto-start off, so an approved draft just waits), device, paired page. */
export async function weeklyWorld(): Promise<WeeklyWorld> {
	const w = await rrWorld({ order: ["nova", "rho"] });
	await writeFile(
		join(w.paths.nova.stateDir, "settings.json"),
		JSON.stringify({ autoStart: false }),
		{ mode: 0o600 },
	);
	await weeklyRunnerUp(w);
	const { page } = await rrPage(w);
	const d = await rrDevice(w);
	await waitFor(() => d.isOnline("nova"), "device sees NOVA");
	return { w, d, page };
}

export const weeklyNow = (w: RrWorld) => Date.now() + w.skew;

/** A whole minute 10 to 11 minutes ahead of the hub's clock. */
export const weeklySoon = (w: RrWorld) =>
	Math.ceil(weeklyNow(w) / WK_MINUTE) * WK_MINUTE + 10 * WK_MINUTE;

/** Moves the hub's (and the runner's weekly) clock to `at`. */
export function weeklyMoveTo(w: RrWorld, at: number) {
	w.skew = at - Date.now();
}
/** Moves the clock just past `at`. */
export const weeklyPass = (w: RrWorld, at: number) =>
	weeklyMoveTo(w, at + 2000);

/** The weekday name and HH:MM of `at`. */
export const weeklyDay = (at: number) => DAYS[new Date(at).getUTCDay()];
export const weeklyTime = (at: number) =>
	new Date(at).toISOString().slice(11, 16);

/** The first `day` `time` after `from`. */
export function weeklyNextAt(day: string, time: string, from: number): number {
	const midnight = Math.floor(from / WK_DAY) * WK_DAY;
	for (let i = 0; i <= 7; i++) {
		const at = Date.parse(
			`${new Date(midnight + i * WK_DAY).toISOString().slice(0, 10)}T${time}:00Z`,
		);
		if (weeklyDay(at) === day && at > from) return at;
	}
	throw new Error(`no ${day} ${time}`);
}

/** `at` as the page shows it (dateTimeText), with or without the year. */
const shownAt = (at: number) => {
	const d = new Date(at);
	return `(?:\\d{4}/)?\\b${d.getUTCMonth() + 1}/${d.getUTCDate()} ${weeklyTime(at)}`;
};

// Page

/** Assumed: a `<section>` in the Daily tests tab headed "Weekly check". */
export const weeklySection = (page: Page) =>
	page.locator("fox-daily section").filter({
		has: page.getByRole("heading", { name: "Weekly check", exact: true }),
	});

/** The Daily tests tab, (re)loaded by a click on it, and its Weekly check section. */
export async function weeklyOpen(page: Page): Promise<Locator> {
	await rrTab(page, "Daily tests");
	await page.locator("fox-daily").waitFor({ state: "visible", ...SHORT });
	const s = weeklySection(page);
	await s.waitFor({ state: "visible", ...SHORT }).catch(() => {
		throw new Error('the Daily tests tab has no "Weekly check" section');
	});
	return s;
}

export async function weeklyReload(page: Page): Promise<Locator> {
	await page.reload();
	await page.locator("nav.tabs").waitFor({ state: "visible", ...SHORT });
	return weeklyOpen(page);
}

/** Assumed: a select "Day" with the English weekday names. */
const dayBox = (s: Locator) => s.getByLabel("Day", { exact: true });
/** Assumed: a time input "Time". */
const timeBox = (s: Locator) => s.getByLabel("Time", { exact: true });
/** Assumed: one checkbox per listed repo, labelled with its name. */
const repoBox = (s: Locator, repo: string) =>
	s.getByRole("checkbox", { name: repo, exact: true });
/**
 * Assumed: which runner checks is either not a setting, or a select "Runner"
 * as the daily test has. NOVA is the only one running either way.
 */
const runnerBox = (s: Locator) => s.getByLabel("Runner", { exact: true });

export interface WeeklyForm {
	day: string;
	time: string;
	repos: string[];
}

/** What the form shows. */
export async function weeklyForm(s: Locator): Promise<WeeklyForm> {
	const repos: string[] = [];
	for (const r of RR_REPOS)
		if (await repoBox(s, r).isChecked(SHORT)) repos.push(r);
	return {
		day: await dayBox(s).evaluate(
			(e) => (e as HTMLSelectElement).selectedOptions[0]?.label ?? "",
		),
		time: await timeBox(s).inputValue(SHORT),
		repos,
	};
}

/** Waits until the form shows `f`. */
export async function weeklyFormIs(s: Locator, f: WeeklyForm) {
	let last: WeeklyForm | undefined;
	await waitFor(
		async () => {
			last = await weeklyForm(s);
			return JSON.stringify(last) === JSON.stringify(f);
		},
		"the form filled",
		STEP,
	).catch(() => assert.deepEqual(last, f));
}

/** Fills the form and saves it. Assumed: "Save" also turns the check on. */
export async function weeklySave(page: Page, f: WeeklyForm) {
	const s = await weeklyOpen(page);
	if (await runnerBox(s).count())
		await runnerBox(s).selectOption({ label: "NOVA" }, SHORT);
	await dayBox(s).selectOption({ label: f.day }, SHORT);
	await timeBox(s).fill(f.time, SHORT);
	for (const r of RR_REPOS)
		await repoBox(s, r).setChecked(f.repos.includes(r), SHORT);
	await button(s, "Save").click(SHORT);
}

/** Saves a check of `repos` at `at` and waits until the page says it runs then. */
export async function weeklySet(page: Page, at: number, repos: string[]) {
	await weeklySave(page, {
		day: weeklyDay(at),
		time: weeklyTime(at),
		repos,
	});
	await weeklyNextIs(page, at);
}

/** Assumed: a button "Turn off", there while the check is on. */
export const weeklyOffButton = (s: Locator) => button(s, "Turn off");

async function textIs(page: Page, at: (s: Locator) => Locator, re: RegExp) {
	let last = "";
	await waitFor(
		async () => {
			// The tab's click loads the hub's state again.
			last = (await at(await weeklyOpen(page)).allInnerTexts()).join("\n");
			return re.test(last);
		},
		`${re}`,
		STEP,
	).catch((e: Error) => {
		throw new Error(`${e.message}; the page shows: ${last || "(nothing)"}`);
	});
}

/** The section says the next run is at `at`. Assumed: "Next …" and the time on one line. */
export const weeklyNextIs = (page: Page, at: number) =>
	textIs(page, (s) => s, new RegExp(`\\bnext\\b[^\\n]*${shownAt(at)}`, "i"));

/** The section names no next run, and still none once the tab has loaded. */
export async function weeklyNoNext(page: Page) {
	const s = await weeklyOpen(page);
	const end = performance.now() + 1000;
	do {
		const text = (await s.allInnerTexts()).join("\n");
		assert.doesNotMatch(text, /\bnext\b[^\n]*\d\d:\d\d/i);
		await sleep(100);
	} while (performance.now() < end);
}

/** Assumed: `repo`'s last result is an element with `data-repo="<name>"`. */
export const weeklyRow = (s: Locator, repo: string) =>
	s.locator(`[data-repo="${repo}"]`);

/** `repo`'s result row matches `re`. */
export const weeklyRowIs = (page: Page, repo: string, re: RegExp) =>
	textIs(page, (s) => weeklyRow(s, repo), re);

/** `repo`'s result row has the time of the check at `at`. */
export const weeklyRowAt = (page: Page, repo: string, at: number) =>
	weeklyRowIs(page, repo, new RegExp(shownAt(at)));

export const weeklyTicketLink = (row: Locator, id: number) =>
	row.locator(`a[href="#/tickets/FOX-${id}"]`);
export const weeklyChatLink = (row: Locator, sid: string) =>
	row.locator(`a[href="#/chat/${sid}"]`);

// Sessions

/** NOVA's planner sessions on `repo`, by id (the tests open none themselves). */
export async function weeklySessions(
	{ d }: WeeklyWorld,
	repo: string,
): Promise<string[]> {
	// A listed repo is named by its path in the repo list.
	return (await listedOn(d, "nova"))
		.filter((s) => s.planner && s.repo === rrPath(repo))
		.map((s) => s.sessionId);
}

/** Waits for `n` check sessions on `repo` in all; the one not in `before`. */
export async function weeklyOpened(
	x: WeeklyWorld,
	repo: string,
	before: string[] = [],
): Promise<string> {
	const sid = await waitFor(
		async () =>
			(await weeklySessions(x, repo)).find((s) => !before.includes(s)),
		`a weekly check session on ${repo}`,
		STEP,
	);
	return sid as string;
}

/** No session but `known` opens on `repo` for a while (the hub looks every 100 ms). */
export async function weeklyNone(
	x: WeeklyWorld,
	repo: string,
	known: string[],
	what: string,
) {
	const end = performance.now() + 1500;
	do {
		assert.deepEqual(
			(await weeklySessions(x, repo)).sort(),
			[...known].sort(),
			`${what}: no session on ${repo}`,
		);
		await sleep(100);
	} while (performance.now() < end);
}

/** The session's argv, `fox-runner` env and first message. */
export const weeklySession = (w: RrWorld, sid: string) =>
	conceptSession({ paths: w.paths.nova } as unknown as RepoWorld, sid);

/** session.close, retried while the turn still runs. */
export const weeklyClose = (d: DeviceClient, sessionId: string) =>
	waitFor(
		async () => (await d.command("session.close", { sessionId })).ok,
		`close ${sessionId}`,
		STEP,
	);

/** What `ticket draft create` gets for a draft titled `title`. */
export const weeklyDraftArgs = (title: string, ...more: string[]) => [
	...["ticket", "draft", "create", "--title", title],
	...["--story", `As the owner I want ${title}.`],
	...["--criterion", "Given the code, When built, Then it works as before"],
	...more,
];

// Signature

/** The first envelope anywhere in `x`. */
function envelopeIn(x: unknown): Envelope | undefined {
	if (isEnvelope(x)) return x;
	if (!x || typeof x !== "object") return;
	for (const v of Object.values(x)) {
		const e = envelopeIn(v);
		if (e) return e;
	}
}

/** The signed settings each later save of `page` sends to the hub, oldest first. */
export function weeklySaves(page: Page): Envelope[] {
	const saved: Envelope[] = [];
	page.on("request", (r) => {
		if (r.method() === "GET") return;
		try {
			const e = envelopeIn(JSON.parse(r.postData() ?? ""));
			if (e) saved.push(e);
		} catch {}
	});
	return saved;
}

/** `e` is signed by the paired page (rrPage's device "Playwright" at NOVA). */
export async function weeklySignedByPage(w: RrWorld, e: Envelope) {
	const devices = JSON.parse(
		await readFile(join(w.paths.nova.configDir, "devices.json"), "utf8"),
	) as { kid: string; pub: string; name: string }[];
	const page = devices.find((x) => x.name === "Playwright");
	assert.ok(page, "the page is a paired device");
	assert.equal(e.from, page.kid, "signed by the page's device");
	assert.ok(
		await verifySignature(e, await importPublicKey(page.pub)),
		"the signature holds",
	);
}

export type WeeklyFrame = Record<string, unknown> & { t: string };

/**
 * Records the hub's weekly check requests to the runners; `alter` changes
 * one on its way, as a dishonest hub or a changed hub.db would. Assumed: one
 * frame per repo, `t` naming "weekly", `repo` its name, and the signed
 * settings (an envelope) somewhere in it.
 */
export function weeklyTap(
	w: RrWorld,
	alter: (f: WeeklyFrame) => WeeklyFrame | Promise<WeeklyFrame> = (f) => f,
) {
	const relay = w.relay as unknown as {
		toRunner(id: string, f: WeeklyFrame): boolean;
	};
	const send = relay.toRunner.bind(relay);
	const seen: WeeklyFrame[] = [];
	relay.toRunner = (id, f) => {
		if (!/weekly/i.test(f.t)) return send(id, f);
		seen.push(structuredClone(f));
		void Promise.resolve(alter(structuredClone(f))).then((g) => send(id, g));
		return true;
	};
	return {
		seen,
		/** Sends `f` to NOVA as it is. */
		send: (f: WeeklyFrame) => assert.ok(send("nova", f), "NOVA is online"),
	};
}

/** The signed settings in a weekly frame. */
export function weeklyGrant(f: WeeklyFrame): Envelope {
	const e = envelopeIn(f);
	assert.ok(e, `signed settings in the frame: ${JSON.stringify(f)}`);
	return e;
}

/** `f` with its signed settings changed in place. */
function regrant(f: WeeklyFrame, change: Partial<Envelope>): WeeklyFrame {
	Object.assign(weeklyGrant(f), change);
	return f;
}

/** The settings without their signature. */
export function weeklyUnsigned(f: WeeklyFrame): WeeklyFrame {
	delete (weeklyGrant(f) as Partial<Envelope>).sig;
	return f;
}

/** The same settings, properly signed by a device no runner knows. */
export async function weeklyByStranger(f: WeeklyFrame): Promise<WeeklyFrame> {
	const e = weeklyGrant(f);
	return regrant(
		f,
		await signEnvelope(await generateSigningKey(), e.type, e.body),
	);
}

/** One more repo in the settings than was signed. Assumed: the body lists repo names in an array. */
export function weeklyWidened(f: WeeklyFrame): WeeklyFrame {
	const was = JSON.stringify(weeklyGrant(f).body);
	const body = was.replace('"fox"', '"fox","win-app"');
	assert.notEqual(body, was, `the signed settings list "fox": ${was}`);
	return regrant(f, { body: JSON.parse(body) });
}
