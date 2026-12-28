/**
 * FOX-254: sessions whose fake claude really edits files ("EDIT <json>"),
 * watched on the chat page. A `repo-world.ts` world with one listed repo
 * cloned at `clone` (a.txt, b.txt, book.ipynb), its runner, a paired page
 * and a device. Only what the owner sees is looked at: question cards and
 * the files.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SessionCreate, SessionHistory, SessionInfo } from "@fox/shared";
import type { Page } from "playwright";
import type { DeviceClient } from "../../src/devtools/device.ts";
import { openChat } from "./chat-time.ts";
import { runnerProcess } from "./finish-world.ts";
import { grokPane } from "./grok.ts";
import {
	type RepoWorld,
	repoAdded,
	repoDevice,
	repoPage,
	repoRunner,
	repoWorld,
} from "./repo-world.ts";
import { sleep, waitFor } from "./util.ts";

export const EDIT_APP = { name: "demo-app", path: "work/demo-app" };
const STEP = 10_000;

const notebook = (source: string) =>
	JSON.stringify({
		cells: [{ id: "c1", cell_type: "code", metadata: {}, source, outputs: [] }],
		metadata: {},
		nbformat: 4,
		nbformat_minor: 5,
	});

export interface EditWorld {
	w: RepoWorld;
	d: DeviceClient;
	page: Page;
	clone: string;
	kill?(): void;
}

/** `ownProcess`: the runner is a process of its own, and `kill` ends it outright. */
export async function editWorld(
	o: { ownProcess?: boolean } = {},
): Promise<EditWorld> {
	const w = await repoWorld({
		clone: [EDIT_APP.path],
		seed: async (work) => {
			await writeFile(join(work, "b.txt"), "one\n");
			await writeFile(join(work, "book.ipynb"), notebook("x = 1"));
		},
	});
	await repoAdded(w, { ...EDIT_APP, url: w.up });
	const proc = o.ownProcess ? await killableRunner(w) : undefined;
	if (!proc) await repoRunner(w);
	const page = await repoPage(w);
	const d = await repoDevice(w);
	await waitFor(() => d.isOnline("nova"), "device sees the runner");
	return {
		w,
		d,
		page,
		clone: join(w.home, EDIT_APP.path),
		kill: proc && (() => void proc.kill("SIGKILL")),
	};
}

/** The world's runner as its own process, for the test to signal; the world's close kills it. */
export async function killableRunner(w: RepoWorld) {
	let kill = () => {};
	const close = w.close;
	w.close = async () => {
		kill();
		await close();
	};
	return runnerProcess(
		w,
		{ role: "nova", paths: w.paths, home: w.home },
		(proc) => {
			kill = () => void proc.kill("SIGKILL");
		},
	);
}

const events = async (d: DeviceClient, sessionId: string) =>
	(
		await d.request<SessionHistory, "session.history">("session.history", {
			sessionId,
			fromSeq: 0,
		})
	).events.map((e) => e.event as Record<string, unknown>);

export const editSessionInfo = async (d: DeviceClient, sid: string) =>
	(
		await d.request<{ sessions: SessionInfo[] }, "session.list">(
			"session.list",
			{},
		)
	).sessions.find((s) => s.sessionId === sid);

const turns = async (d: DeviceClient, sid: string) =>
	(await events(d, sid)).filter((e) => e.type === "result").length;

/** Session `sid` has had `n` turns and none runs. */
export const editTurnsEnded = (d: DeviceClient, sid: string, n: number) =>
	waitFor(
		async () =>
			(await turns(d, sid)) >= n &&
			(await editSessionInfo(d, sid))?.busy === false,
		`${n} turns of ${sid} ended`,
		STEP,
	);

/** The init line of the session's latest turn. */
export const editInit = async (d: DeviceClient, sid: string) =>
	(await events(d, sid)).findLast(
		(e) => e.type === "system" && e.subtype === "init",
	) as unknown as {
		argv: string[];
		cwd: string;
		pid: number;
		foxEnv: Record<string, string>;
	};

/** A new session, its first turn ended; its id. */
export async function editSession(d: DeviceClient, body: SessionCreate) {
	const { sessionId } = await d.request<
		{ sessionId: string },
		"session.create"
	>("session.create", body);
	await editTurnsEnded(d, sessionId, 1);
	return sessionId;
}

/** Every question card in the open chat, answered ones too. */
export const editCards = (page: Page) => grokPane(page).locator("fox-ask-card");
/** The card that waits for an answer. */
export const openCard = (page: Page) =>
	grokPane(page).locator("fox-ask-card:not([data-state])");

/** Opens `sid`'s chat page. */
export async function showEditChat(page: Page, d: DeviceClient, sid: string) {
	const title = (await editSessionInfo(d, sid))?.title ?? "";
	const pane = await openChat(page, sid);
	await pane
		.locator(".chat-head strong")
		.filter({ hasText: title.slice(0, 20) })
		.waitFor({ timeout: STEP });
}

/** One edit claude is told to make: `file` holds `after` once it is done. */
export interface EditCall {
	name: "Edit" | "Write" | "NotebookEdit";
	input: Record<string, string>;
	file: string;
	after: string;
}
export const EDIT_TOOLS = ["Edit", "Write", "NotebookEdit"] as const;

/** An edit in `dir` with tool `name`: b.txt's text, a new file `fresh`, or the notebook's cell. */
export function editCall(
	dir: string,
	name: EditCall["name"],
	fresh = "new.txt",
): EditCall {
	if (name === "Edit") {
		const file = join(dir, "b.txt");
		return {
			name,
			file,
			input: { file_path: file, old_string: "one", new_string: "two" },
			after: "two\n",
		};
	}
	if (name === "Write") {
		const file = join(dir, fresh);
		return {
			name,
			file,
			input: { file_path: file, content: `${fresh}\n` },
			after: `${fresh}\n`,
		};
	}
	const file = join(dir, "book.ipynb");
	return {
		name,
		file,
		input: { notebook_path: file, cell_id: "c1", new_source: "x = 2" },
		after: notebook("x = 2"),
	};
}

/** What `call`'s file holds (undefined: there is none). */
export const editOnDisk = (call: EditCall) =>
	existsSync(call.file) ? readFileSync(call.file, "utf8") : undefined;

/** The owner's message `text` to `sid`. */
export async function sayTo(d: DeviceClient, sid: string, text: string) {
	const ack = await d.command("session.send", { sessionId: sid, text });
	assert.equal(ack.ok, true, ack.error ?? "");
}

const tell = (d: DeviceClient, sid: string, c: EditCall) =>
	sayTo(d, sid, `EDIT ${JSON.stringify({ name: c.name, input: c.input })}`);

/**
 * Claude goes to make `call` in `sid` (its chat open): a card for that tool
 * with Allow and Deny comes up, and the file stays as it was meanwhile.
 */
export async function editAsks(
	{ d, page }: EditWorld,
	sid: string,
	call: EditCall,
) {
	const before = editOnDisk(call);
	assert.notEqual(before, call.after, "the edit changes something");
	await tell(d, sid, call);
	const card = openCard(page);
	await card
		.waitFor({ timeout: STEP })
		.catch(() =>
			assert.fail(
				`no Allow/Deny card for ${call.name}; the file is ${editOnDisk(call) === before ? "unchanged" : "already changed"}`,
			),
		);
	assert.match((await card.textContent()) ?? "", new RegExp(call.name));
	for (const name of ["Allow", "Deny"])
		await card.getByRole("button", { name, exact: true }).waitFor();
	await sleep(500);
	assert.equal(editOnDisk(call), before, "unchanged until the owner answers");
}

/** The owner presses `name` on the waiting card; that turn ends. */
export async function answerCard(
	{ d, page }: EditWorld,
	sid: string,
	name: "Allow" | "Deny",
) {
	const n = await turns(d, sid);
	await openCard(page).getByRole("button", { name, exact: true }).click();
	await editTurnsEnded(d, sid, n + 1);
	await openCard(page).waitFor({ state: "detached", timeout: STEP });
}

/** Claude makes `call` in `sid` (its chat open) at once: no new card, the file written. */
export async function editsAtOnce(
	{ d, page }: EditWorld,
	sid: string,
	call: EditCall,
) {
	assert.notEqual(editOnDisk(call), call.after, "the edit changes something");
	const cards = await editCards(page).count();
	const n = await turns(d, sid);
	// The paragraph: a reply's own text starts with its time.
	const said = grokPane(page)
		.locator(".items .msg.assistant p")
		.filter({ hasText: /^edited / });
	const replies = await said.count();
	await tell(d, sid, call);
	await waitFor(
		async () => {
			assert.equal(
				await openCard(page).count(),
				0,
				`a card came up for ${call.name}`,
			);
			return (await turns(d, sid)) > n;
		},
		`${call.name} done without an answer`,
		STEP,
	);
	assert.equal(editOnDisk(call), call.after, `${call.name} is done`);
	await waitFor(
		async () => (await said.count()) > replies,
		"the page shows the turn",
		STEP,
	);
	assert.equal(await editCards(page).count(), cards, "no new card");
	await editTurnsEnded(d, sid, n + 1);
}
