/**
 * FOX-283 helpers: a hub, a NOVA runner with the fake claude and paired
 * browser pages, whose chat list and header bar the tests of marked chats
 * drive. Sessions are live ones made by a DeviceClient or ended ones written
 * to the sessions dir (a meta.json and an out.jsonl whose mtime is the last
 * activity). A mark is only ever set with the page's own Mark button.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readdir,
	rm,
	stat,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Ack,
	generateSigningKey,
	type SessionHistory,
	type SessionInfo,
} from "@fox/shared";
import type { Locator, Page } from "playwright";
import { RunnerStore } from "../../../hub/src/runners.ts";
import type { DeviceClient } from "../../src/devtools/device.ts";
import { controlSocket, type RunnerPaths } from "../../src/paths.ts";
import { Runner } from "../../src/runner.ts";
import { loadOrCreateRunnerKey } from "../../src/store.ts";
import { jwt, ownerHeaders } from "./access.ts";
import {
	type AdminPage,
	buildWeb,
	closeBrowser,
	openAdmin,
	pairInPage,
	webDirs,
} from "./browser.ts";
import { connectDevice, restartTo, startHub, type TestHub } from "./hub.ts";
import { namedRepos } from "./repos.ts";
import { FAKE_CLAUDE } from "./session-env.ts";
import { git, gitRepo, sleep, waitFor } from "./util.ts";

const MINUTE = 60_000;
/** How long the page may take to show something: short, so a RED run is quick. */
export const SHOWN = { timeout: 5000 };

/** A section of the list, by the word in its heading. */
export type MarkSection = "Marked" | "Active" | "Ended" | "Archived";

interface Seed {
	cwd?: string;
	/** Last activity, this long before now (default 60). */
	minutesAgo?: number;
	/** Archived this long before now; at most `minutesAgo`. */
	archivedMinutesAgo?: number;
	parent?: string;
	planner?: boolean;
	/** With a real worktree of the repo on disk. */
	worktree?: boolean;
}

export class MarkWorld {
	readonly #tmp: string;
	readonly #hub: TestHub;
	readonly #named: ReturnType<typeof namedRepos>;
	readonly #web: Awaited<ReturnType<typeof webDirs>>;
	readonly #paths: RunnerPaths;
	readonly #pages: AdminPage[] = [];
	#runner: Runner;
	#device!: DeviceClient;
	/** The git repo sessions run in unless told otherwise. */
	readonly repo: string;

	private constructor(o: {
		tmp: string;
		hub: TestHub;
		named: ReturnType<typeof namedRepos>;
		web: Awaited<ReturnType<typeof webDirs>>;
		paths: RunnerPaths;
		repo: string;
	}) {
		this.#tmp = o.tmp;
		this.#hub = o.hub;
		this.#named = o.named;
		this.#web = o.web;
		this.#paths = o.paths;
		this.repo = o.repo;
		this.#runner = this.#newRunner();
	}

	static async start(): Promise<MarkWorld> {
		const tmp = await mkdtemp(join(tmpdir(), "fox-e2e-marks-"));
		const repo = gitRepo(join(tmp, "repo"));
		const named = namedRepos();
		const store = new RunnerStore(join(tmp, "hub.db"));
		const web = await webDirs();
		await buildWeb(web);
		const hub = await startHub({
			web,
			runners: store,
			repos: named.repos,
			log: () => {},
		});
		const paths = {
			configDir: join(tmp, "config"),
			stateDir: join(tmp, "state"),
		};
		await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
		const key = await generateSigningKey();
		await writeFile(
			join(paths.configDir, "devices.json"),
			JSON.stringify([
				{ kid: key.kid, pub: key.pub, name: "cli", pairedAt: "x" },
			]),
			{ mode: 0o600 },
		);
		const runnerKey = await loadOrCreateRunnerKey(paths.configDir);
		store.add(runnerKey.pub, "NOVA", "nova");
		const w = new MarkWorld({ tmp, hub, named, web, paths, repo });
		await w.#runner.start();
		w.#device = await connectDevice(hub.base, key, runnerKey.pub);
		return w;
	}

	#newRunner() {
		return new Runner({
			paths: this.#paths,
			hubUrl: `${this.#hub.base}/runner/ws`,
			hubHeaders: async () => ({
				"Cf-Access-Jwt-Assertion": await jwt(
					{ common_name: "fox.access" },
					"aud-runner",
				),
			}),
			claude: { bin: process.execPath, prefixArgs: [FAKE_CLAUDE] },
			log: (m) => {
				if (process.env.FOX_E2E_LOG) console.error(`[nova] ${m}`);
			},
			slashProbeTimeoutMs: 1500,
			selfCheckIntervalMs: 60_000,
		});
	}

	/** Stops the runner and starts a new one on the same config and state. */
	async restartRunner() {
		this.#runner = await restartTo(
			this.#runner,
			this.#newRunner(),
			this.#device,
		);
	}

	/** A fresh browser profile, paired with the runner under `name`. */
	async pairedBrowser(name: string): Promise<AdminPage> {
		const a = await openAdmin(this.#hub.http, ownerHeaders);
		this.#pages.push(a);
		await pairInPage(a.page, controlSocket(this.#paths), name);
		await a.page.locator("nav.tabs").waitFor({ state: "visible" });
		return a;
	}

	/** Pages closed, turns stopped, claudes closed, the sessions dir emptied. */
	async reset() {
		for (const a of this.#pages.splice(0)) await a.context.close();
		for (const s of await this.listed()) {
			if (!s.running) continue;
			const { sessionId } = s;
			if (s.busy || s.waiting)
				await this.#device.command("session.interrupt", { sessionId });
			await waitFor(
				async () =>
					(await this.#device.command("session.close", { sessionId })).ok,
				`close ${sessionId}`,
			);
		}
		for (const id of await readdir(this.#sessions()).catch(() => []))
			await rm(this.sessionDir(id), { recursive: true, force: true });
	}

	async stop() {
		for (const a of this.#pages.splice(0)) await a.context.close();
		await closeBrowser();
		this.#device?.close();
		await this.#runner.stop();
		this.#hub.made.close();
		this.#hub.server.close();
		this.#named.remove();
		await rm(this.#tmp, { recursive: true, force: true });
		await rm(this.#web.distDir, { recursive: true, force: true });
	}

	// ---- sessions ----

	#sessions = () => join(this.#paths.stateDir, "sessions");
	sessionDir = (id: string) => join(this.#sessions(), id);
	worktreeDir = (id: string) => join(this.#paths.stateDir, "worktrees", id);

	/** The path of a repo on the hub's list: "fox" or "other-repo". */
	listedRepo(name: string): string {
		const r = this.#named.repos.find((x) => x.name === name);
		assert.ok(r, `${name} is on the repo list`);
		return r.path;
	}

	async listed(): Promise<SessionInfo[]> {
		return (
			await this.#device.request<{ sessions: SessionInfo[] }, "session.list">(
				"session.list",
				{},
			)
		).sessions;
	}
	async info(id: string): Promise<SessionInfo> {
		const s = (await this.listed()).find((x) => x.sessionId === id);
		assert.ok(s, `session.list has ${id}`);
		return s;
	}

	/** A session whose claude is there, its first turn done (Idle). */
	async idle(prompt: string, o: { manager?: boolean } = {}): Promise<string> {
		const { sessionId } = await this.#device.request<
			{ sessionId: string },
			"session.create"
		>("session.create", { cwd: this.repo, prompt, ...o });
		await waitFor(
			async () =>
				(
					await this.#device.request<SessionHistory, "session.history">(
						"session.history",
						{ sessionId, fromSeq: 0 },
					)
				).events.some((e) => (e.event as { type?: string }).type === "result"),
			"first result",
		);
		await waitFor(
			async () => !(await this.info(sessionId)).busy,
			"the first turn is over",
		);
		return sessionId;
	}

	/** Sends `text`, which starts a turn that does not end by itself, and waits for `state`. */
	async sendInto(id: string, text: string, state: "busy" | "waiting") {
		const a = await this.#device.command("session.send", {
			sessionId: id,
			text,
		});
		assert.equal(a.ok, true, `session.send: ${a.error}`);
		await waitFor(async () => (await this.info(id))[state], `${id} ${state}`);
	}

	/** A turn in flight (Running) for longer than any test. */
	async busy(prompt: string): Promise<string> {
		const id = await this.idle(prompt);
		await this.sendInto(id, "SLEEP 600000", "busy");
		return id;
	}

	/**
	 * Makes a live session's last activity `minutesAgo` before now, once its
	 * claude has written nothing for a while.
	 */
	async aged(id: string, minutesAgo: number) {
		const out = join(this.sessionDir(id), "out.jsonl");
		let size = -1;
		await waitFor(async () => {
			const before = size;
			size = (await stat(out)).size;
			if (size > 0 && size === before) return true;
			await sleep(400);
			return false;
		}, "claude is quiet");
		const at = new Date(Date.now() - minutesAgo * MINUTE);
		await utimes(out, at, at);
	}

	/** An ended session, written straight to disk. */
	async ended(title: string, o: Seed = {}): Promise<string> {
		const id = randomUUID();
		const cwd = o.cwd ?? this.repo;
		const at = new Date(Date.now() - (o.minutesAgo ?? 60) * MINUTE);
		let worktree: object | undefined;
		if (o.worktree) {
			const path = this.worktreeDir(id);
			const branch = `fox/${id.slice(0, 8)}`;
			git(cwd, "worktree", "add", "-q", "-b", branch, path, "main");
			worktree = { repo: cwd, path, branch, base: "main" };
		}
		await mkdir(this.sessionDir(id), { recursive: true });
		await writeFile(
			join(this.sessionDir(id), "meta.json"),
			JSON.stringify({
				id,
				cwd,
				createdAt: new Date(at.getTime() - MINUTE).toISOString(),
				title,
				...(o.parent && { parent: o.parent }),
				...(o.planner && { planner: { repoDir: cwd } }),
				...(worktree && { worktree }),
				...(o.archivedMinutesAgo !== undefined && {
					archivedAt: new Date(
						Date.now() - o.archivedMinutesAgo * MINUTE,
					).toISOString(),
				}),
			}),
		);
		const out = join(this.sessionDir(id), "out.jsonl");
		await writeFile(
			out,
			`${JSON.stringify({ type: "result", result: "x" })}\n`,
		);
		await utimes(out, at, at);
		return id;
	}

	/** Archives `id` and its workers, its claude closed first if it has one. */
	async archive(id: string) {
		if ((await this.info(id)).running) {
			const c: Ack = await this.#device.command("session.close", {
				sessionId: id,
			});
			assert.equal(c.ok, true, `session.close: ${c.error}`);
			await waitFor(async () => !(await this.info(id)).running, `${id} ended`);
		}
		const a: Ack = await this.#device.command("session.archive", {
			sessionId: id,
		});
		assert.equal(a.ok, true, `session.archive: ${a.error}`);
	}

	/** Runs the cleanup now: a signed `runner.retention {days}` does it at once. */
	async cleanUp(days: number) {
		const a: Ack = await this.#device.command("runner.retention", { days });
		assert.equal(a.ok, true, `runner.retention: ${a.error}`);
	}

	// ---- the page ----

	chat = (page: Page) => page.locator("fox-app main > fox-chat");
	list = (page: Page) => this.chat(page).locator("nav.sessions");
	stateFilter = (page: Page) => this.list(page).locator("fox-multi-select");
	row = (page: Page, id: string) =>
		this.list(page).locator(`button.session[data-session="${id}"]`);
	/** The section whose heading is 「<name> (N)」. */
	section = (page: Page, name: MarkSection): Locator =>
		this.list(page)
			.locator("section.session-section")
			.filter({
				has: page.locator("h3", {
					hasText: new RegExp(`^${name} \\(\\d+\\)$`),
				}),
			});
	/** A button of the open chat's header bar. */
	headButton = (page: Page, name: string): Locator =>
		this.chat(page)
			.locator("section.pane.chat .chat-head")
			.getByRole("button", { name, exact: true });

	/** The Chat tab with its list loaded afresh (files written to disk send no hint). */
	async showList(page: Page) {
		const tab = page
			.locator("nav.tabs")
			.getByRole("button", { name: "Chat", exact: true });
		await tab.click();
		await this.chat(page).waitFor();
		// The open tab's button reloads it in place.
		await tab.click();
	}

	/** Clicks the row and waits until its chat is the open one. */
	async open(page: Page, id: string) {
		await this.row(page, id).click(SHOWN);
		await this.chat(page)
			.locator(`button.session.active[data-session="${id}"]`)
			.waitFor(SHOWN);
		await this.chat(page)
			.locator("section.pane.chat .chat-head")
			.waitFor(SHOWN);
	}

	/** Opens the chat and presses Mark, once; its button then says Unmark. */
	async mark(page: Page, id: string) {
		await this.open(page, id);
		await this.headButton(page, "Mark").click(SHOWN);
		await this.headButton(page, "Unmark").waitFor(SHOWN);
		assert.equal(await this.headButton(page, "Mark").count(), 0);
	}

	/** Opens the chat and presses Unmark, once; its button then says Mark. */
	async unmark(page: Page, id: string) {
		await this.open(page, id);
		await this.headButton(page, "Unmark").click(SHOWN);
		await this.headButton(page, "Mark").waitFor(SHOWN);
		assert.equal(await this.headButton(page, "Unmark").count(), 0);
	}

	/** Every section on the page: its heading and its rows' ids, top to bottom. */
	sections = (page: Page): Promise<[string, string[]][]> =>
		this.list(page)
			.locator("section.session-section")
			.evaluateAll((ss) =>
				ss.map((s) => [
					s.querySelector("h3")?.textContent ?? "",
					[...s.querySelectorAll("button.session")].map(
						(b) => b.getAttribute("data-session") ?? "",
					),
				]),
			);

	/** Waits until the whole list is exactly `want`, else fails with the difference. */
	async showsSections(page: Page, want: [string, string[]][], what: string) {
		const same = async () =>
			JSON.stringify(await this.sections(page)) === JSON.stringify(want);
		await waitFor(same, what, SHOWN.timeout).catch(() => {});
		assert.deepEqual(await this.sections(page), want, what);
	}
}
