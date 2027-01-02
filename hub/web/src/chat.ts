import type { Repo } from "../../../shared/src/index.ts";
import {
	type ImageAttachment,
	imageProblem,
	NO_RUNNER,
	NoAnswer,
	type PlanningState,
	planningLabel,
	ReadCutOff,
	type RunnerId,
	type RunnerMsg,
	runnersInOrder,
	type SessionArchived,
	type SessionClosed,
	type SessionCommands,
	type SessionHistory,
	type SessionInfo,
	type SessionInspect,
	type SessionWithdrawn,
	SLASH_WITH_IMAGES,
	type SlashCommand,
	sendProblem,
	slashWithImages,
} from "../../../shared/src/index.ts";
import { backgroundLabel, type FoxActivity } from "./activity.ts";
import { api } from "./api.ts";
import { backButton } from "./back-button.ts";
import "./ask-card.ts";
import "./attach.ts";
import type { AskAnswer, FoxAskCard } from "./ask-card.ts";
import type { FoxAttach } from "./attach.ts";
import { fillToolResult, redate, renderItem, thumbs } from "./chat-items.ts";
import { type CloseReview, closable, stateLabel } from "./close-review.ts";
import { Composer } from "./composer.ts";
import type { KeywordStore } from "./keyword-store.ts";
import "./confirm.ts";
import { copyCodeOnClick } from "./code-copy.ts";
import type { FoxConfirm } from "./confirm.ts";
import type { BrowserConn } from "./conn.ts";
import { answer, busyUntil, el, setText, showText } from "./dom.ts";
import { newSessionPane } from "./new-session.ts";
import { oneAtATime } from "./one-at-a-time.ts";
import { lastRepo, refreshRepoSelect, type Store } from "./repos.ts";
import { navigate, routeHash } from "./router.ts";
import { fillAgentSelect, fillRunnerSelect } from "./runner-select.ts";
import { runnerTag } from "./session-list.ts";
import { withUpdates } from "./session-updates.ts";
import { ToastFeed } from "./toast-feed.ts";
import { READ_KEY, ReadMarks, sessionState, type Unread } from "./unread.ts";
import { type ChatItem, Transcript } from "./view.ts";

/** What is put back into a session's box (taken-back messages). */
interface Draft {
	text: string;
	images: ImageAttachment[];
}

/** Text put back into a box goes on its own line after what is there. */
function joinLines(...parts: (string | undefined)[]): string {
	return parts.filter(Boolean).join("\n");
}
function mergeDraft(a?: Draft, b?: Draft): Draft {
	return {
		text: joinLines(a?.text, b?.text),
		images: [...(a?.images ?? []), ...(b?.images ?? [])],
	};
}

const isAtBottom = (box: HTMLElement) =>
	box.scrollHeight - box.scrollTop - box.clientHeight < 80;

const nextFrame = () => new Promise((r) => requestAnimationFrame(r));

/** The open session's pane: built once per selection, then updated in place. */
interface ChatPane {
	sessionId: string;
	root: HTMLElement;
	/** Which runner it is on (FOX-44). */
	runner: HTMLElement;
	title: HTMLElement;
	sub: HTMLElement;
	close: HTMLButtonElement;
	closeAll: HTMLButtonElement;
	/** 封存 → 確認封存／取消 (FOX-91). */
	archive: FoxConfirm;
	/** 取消封存, while it is archived. */
	restore: HTMLButtonElement;
	/** Mark / Unmark (FOX-283); none on a worker. */
	mark: HTMLButtonElement;
	/** Let a plain session draft tickets (FOX-145); gone once granted. */
	allowTickets: HTMLButtonElement;
	items: HTMLElement;
	/** Messages this page sent that claude has not echoed yet; last in `items`. */
	outbox: HTMLElement;
	/** The listed repo whose keywords are marked, once the list tells it. */
	repo?: string;
	/** 等你說話 / Claude 工作中… and the 中斷 button. */
	status: HTMLElement;
	statusText: HTMLElement;
	/** What claude is doing and for how long (FOX-9). */
	activity: FoxActivity;
	/** 「背景任務（N）」. */
	background: HTMLElement;
	interrupt: HTMLButtonElement;
	input: HTMLTextAreaElement;
	/** Images to go with the next message (FOX-15). */
	attach: FoxAttach;
	send: HTMLButtonElement;
	composer: Composer;
	cards: Map<string, FoxAskCard>;
}

/** A message this page sent, shown until claude echoes it; 撤回 until claude reads it. */
interface Outgoing {
	uuid: string;
	sessionId: string;
	text: string;
	images: ImageAttachment[];
	node: HTMLElement;
	withdraw?: HTMLButtonElement;
	/** When the runner acked the send (unset while it is on its way). */
	sentAt?: number;
}

/** Older messages load once fewer than this many screens of them are left above. */
const OLDER_SCREENS = 2;

/** How long the list waits for each runner (ms). */
const LIST_TIMEOUT_MS = 8000;

/** A runner that did not answer the list for this long gets an error (FOX-276). */
const SILENT_RUNNER_MS = 30_000;

/**
 * <fox-chat>: the 對話 tab. Session list, the open session's transcript with
 * its question cards (<fox-ask-card>), the composer with its slash menu, the
 * 新對話 form and the 全部關閉 review. The page sets `conn` and `store`,
 * passes runner messages to `runnerMsg`, and calls `refresh` / `open`.
 * Nothing that holds typing is rebuilt by an event: the list rows are keyed,
 * the open pane is updated in place, and chat items are only added: new ones
 * at the end, and older ones in front as the owner scrolls up (FOX-240).
 */
export class FoxChat extends HTMLElement {
	conn!: BrowserConn;
	store!: Store;
	keywords?: KeywordStore;
	#repos: readonly Repo[] = [];
	/** The hub's repo list (新對話 and the session filter). */
	get repos() {
		return this.#repos;
	}
	/**
	 * A new list (FOX-128): a 新對話 form not on screen is made again; one on
	 * screen keeps what is typed and gets the new choices in its Directory select.
	 */
	set repos(r: readonly Repo[]) {
		const was = this.#repos;
		this.#repos = r;
		this.#sessionList.repos = r;
		// DeviceConn routes new sessions by their repo (FOX-149).
		if (this.conn) this.conn.repos = r;
		const sel =
			this.#newPane?.querySelector<HTMLSelectElement>("select[name=cwd]");
		if (sel && this.#newPane?.isConnected && r.length && was.length) {
			refreshRepoSelect(sel, lastRepo(this.store, r), this.store, r);
		} else {
			// None to some (or back): the form's note and its Start change too.
			this.#newPane = undefined;
			this.#render();
		}
	}
	#built = false;
	#sessions: SessionInfo[] = [];
	/** FOX-184: the hub's planning marks, by session id. */
	#planning: Record<string, PlanningState> = {};
	#planningApi = api("/admin/api/planning");
	/** performance.now() when each of #sessions arrived (for the status line's seconds). */
	#arrived = new WeakMap<SessionInfo, number>();
	/** What the runners said since the list read in flight was asked for. */
	#updates = new Map<string, SessionInfo | null>();
	/** performance.now() when the open session's runner was last out of reach. */
	#cutAt = 0;
	/** The day the chat's times were written for. */
	#day = "";
	#selected?: string;
	/** #/chat/new (FOX-139): on a phone the New chat form instead of the list. */
	#compose = false;
	#transcript?: Transcript;
	#rendered = 0;
	#fetching = false;
	/** The transcript whose older part is being loaded. */
	#loadingOlder?: Transcript;
	/** A catch-up was asked for while one was running; run again after it. */
	#again = false;
	/**
	 * The toast (FOX-86): the newest action's error, then a form's problem
	 * in here (新對話, the chat box, question cards), then the last list
	 * load's failure, kept apart so a reload keeps the others.
	 */
	readonly #toasts = new ToastFeed(this);
	#composing = false;
	#slash = new Map<string, { at: number; list: Promise<SlashCommand[]> }>();
	/** The 全部關閉 review, shown while set. */
	#closing?: CloseReview;
	#layout = el("div.layout");
	#list = el("nav.sessions");
	#sessionList = el("fox-session-list");
	#newButton = Object.assign(el("button", {}, "+ New chat"), {
		onclick: () => {
			if (!navigate(routeHash({ tab: "chat", compose: true })))
				this.open(undefined, true, true);
		},
	});
	#closeAllButton = Object.assign(el("button.close-all", {}, "Close all…"), {
		onclick: () => void this.#reviewClose(undefined),
	});
	#newPane?: HTMLElement;
	#chat?: ChatPane;
	#closeReview = el("fox-close-review");
	#reads?: ReadMarks;
	/** The unread count last told to the page. */
	#told?: number;
	/**
	 * By uuid. Only in this page's memory: after a reload nothing can be
	 * taken back (the runner does not know which page sent what).
	 */
	#outgoing = new Map<string, Outgoing>();
	/** The open session's claude ended: once the chat is caught up, what it never read comes back. */
	#ended?: { id: string; at: number };
	#refreshing?: Promise<void>;
	#refreshAgain = false;
	/** performance.now() since when each runner has not answered the list. */
	#silentSince = new Map<RunnerId, number>();
	/** A runner did not answer in time, and not for long enough to say so: ask again. */
	#askAgain = false;
	/** Taken-back text for a session whose pane was not open then. */
	#drafts = new Map<string, Draft>();

	constructor() {
		super();
		document.addEventListener("visibilitychange", () => {
			this.#seen();
			this.#newDay();
			// The time in the background does not count.
			if (document.visibilityState === "visible")
				for (const id of this.#silentSince.keys())
					this.#silentSince.set(id, performance.now());
		});
		// Another tab of this device marked something seen.
		window.addEventListener("storage", (e) => {
			if (e.key !== READ_KEY || !this.#reads) return;
			this.#reads.load();
			this.#unreadChanged();
		});
		copyCodeOnClick(this, this.#toasts);
		this.addEventListener("fox-session-pick", (e) => this.#go(e.detail));
		this.addEventListener("fox-session-archive-all", (e) =>
			answer(e, this.#archive(e.detail)),
		);
		this.addEventListener("fox-close-confirm", () => void this.#confirmClose());
		this.addEventListener("fox-close-done", (e) => {
			this.#closing = undefined;
			if (e.detail.scope) this.#go(e.detail.scope);
			else this.#render();
		});
		this.addEventListener("fox-ask-answer", (e) => {
			void this.#answer(e.target as FoxAskCard, e.detail);
		});
	}

	connectedCallback() {
		if (this.#built) {
			// Back from another tab: a re-inserted box lost its scroll position.
			const c = this.#chat;
			if (c) c.items.scrollTop = c.items.scrollHeight;
			void this.#loadOlder();
			this.#seen();
			return;
		}
		this.#built = true;
		this.#sessionList.store = this.store;
		this.#sessionList.repos = this.repos;
		this.#list.append(this.#newButton, this.#closeAllButton, this.#sessionList);
		this.#layout.append(this.#list);
		this.replaceChildren(this.#layout, this.#toasts.toast);
		this.#render();
		this.#seen();
	}

	/** Reload the session list, then fill the open transcript. */
	refresh(): Promise<void> {
		// One list request at a time, and one more if asked meanwhile.
		if (this.#refreshing) {
			this.#refreshAgain = true;
			return this.#refreshing;
		}
		this.#refreshing = (async () => {
			do {
				this.#refreshAgain = false;
				await this.#loadList();
				// Nobody left to ask: the page refreshes once a runner is back.
			} while (this.#refreshAgain && this.conn.anyOnline);
		})().finally(() => {
			this.#refreshing = undefined;
			// Not in the loop above: who waits for this refresh has its answer.
			if (this.#askAgain && this.conn.anyOnline) void this.refresh();
		});
		return this.#refreshing;
	}

	/**
	 * Every online runner's sessions, each marked with its runner (#44).
	 * Throws only when no runner answers.
	 */
	async #fetchList(): Promise<{
		sessions: SessionInfo[];
		error: string;
		answered: RunnerId[];
		complete: boolean;
	}> {
		const c = this.conn;
		// A runner whose key is not the pinned one is not asked: its answer would be dropped.
		const online = c.runners.filter((r) => c.usable(r.id)).map((r) => r.id);
		if (!online.length)
			throw new Error(
				c.anyOnline
					? "Every online runner's key differs from the one remembered: no runner to read from"
					: NO_RUNNER,
			);
		this.#askAgain = false;
		const got = await Promise.allSettled(
			// A short wait: one slow runner must not hold the other's list up.
			online.map(async (runner) => {
				const now = performance.now();
				const since = this.#silentSince.get(runner) ?? now;
				this.#silentSince.set(runner, since);
				const left = since + SILENT_RUNNER_MS - now;
				const r = await this.conn.read<
					{ sessions: SessionInfo[] },
					"session.list"
				>(
					"session.list",
					{},
					runner,
					left > 0 ? Math.min(left, LIST_TIMEOUT_MS) : LIST_TIMEOUT_MS,
				);
				return r.sessions.map((s) => this.#received(s, runner));
			}),
		);
		const sessions: SessionInfo[] = [];
		const errors: string[] = [];
		const answered: RunnerId[] = [];
		const failed: RunnerId[] = [];
		got.forEach((g, i) => {
			const id = online[i];
			const silent = g.status === "rejected" && g.reason instanceof NoAnswer;
			const since = this.#silentSince.get(id) as number;
			if (!silent) this.#silentSince.delete(id);
			if (g.status === "fulfilled") {
				sessions.push(...g.value);
				answered.push(id);
				return;
			}
			failed.push(id);
			// No error: the list is read again once that runner is back.
			if (g.reason instanceof ReadCutOff) return;
			// Its old list stays; it is asked again before an error says so.
			if (silent && performance.now() - since < SILENT_RUNNER_MS) {
				this.#askAgain = true;
				return;
			}
			errors.push(`${c.nameOf(id)}: ${(g.reason as Error).message}`);
		});
		if (!answered.length) throw new Error(errors.join("; "));
		// Every runner there is (not revoked) answered.
		const exist = c.runners.filter((r) => !r.revoked);
		const complete = answered.length === exist.length;
		// One that was asked but did not answer keeps what it listed before.
		sessions.push(
			...this.#sessions.filter((s) => s.runner && failed.includes(s.runner)),
		);
		return { sessions, error: errors.join("; "), answered, complete };
	}

	#received(s: SessionInfo, runner: RunnerId): SessionInfo {
		const mine = { ...s, runner };
		this.#arrived.set(mine, performance.now());
		return mine;
	}

	/** A runner says what its list has for one session now; null = deleted. */
	#update(id: string, session: SessionInfo | null, from: RunnerId) {
		if (this.conn.runnerOf(id) !== from) return;
		const now = session && this.#received(session, from);
		if (id === this.#selected && this.#running() && now?.running === false)
			this.#ended = { id, at: Date.now() };
		if (this.#refreshing) this.#updates.set(id, now);
		// It did not answer the last list read, but it is there.
		else if (this.#silentSince.has(from)) void this.refresh();
		this.#sessions = withUpdates(this.#sessions, [[id, now]]);
		if (id === this.#selected) this.#show();
		else this.#unreadChanged();
	}

	/** The hub's {t:"tickets"} hint (FOX-184): a draft may have changed. */
	ticketsChanged() {
		void this.#reloadPlanning();
	}

	readonly #reloadPlanning = oneAtATime(() => this.#loadPlanning());

	async #loadPlanning() {
		try {
			const r = await this.#planningApi<{
				planning: Record<string, PlanningState>;
			}>("GET");
			this.#planning = r.planning;
		} catch (e) {
			this.#toasts.failure((e as Error).message);
			return;
		}
		this.#renderList();
		this.#renderChat();
	}

	async #loadList() {
		void this.#reloadPlanning();
		const asked = Date.now();
		this.#updates.clear();
		try {
			const r = await this.#fetchList();
			this.#sessions = withUpdates(r.sessions, this.#updates);
			this.#toasts.failure(r.error);
			this.#reads ??= new ReadMarks(this.store);
			this.#reads.sync(this.#sessions, r);
			// No session.exit comes when the runner restarts under claude.
			const s = this.#session();
			if (s?.running === false) this.#lostOutgoing(s.sessionId, asked);
		} catch (e) {
			this.#toasts.failure((e as Error).message);
		}
		this.#show();
	}

	#show() {
		this.#markSeen();
		this.#render();
		this.#announce();
		if (this.#reachable()) void this.#catchUp();
	}

	/** The open session's runner, if it can answer now; if not, the list load after it is back catches up. */
	#reachable(): RunnerId | undefined {
		const on = this.#selected && this.conn.runnerOf(this.#selected);
		return on && this.conn.usable(on) ? on : undefined;
	}

	/** A 封存ed session is never news. */
	#unread = (s: SessionInfo): Unread =>
		s.archived ? undefined : this.#reads?.unread(s);

	/**
	 * The open session counts as seen only while the owner can see it: the
	 * 對話 tab is shown and the browser tab is visible.
	 */
	#markSeen(): boolean {
		const s = this.#session();
		return (
			s !== undefined &&
			this.isConnected &&
			document.visibilityState === "visible" &&
			this.#reads?.mark(s) === true
		);
	}

	/** Mark the open session seen now (shown again, picked) and update the list. */
	#seen() {
		if (this.#markSeen()) this.#unreadChanged();
	}

	#unreadChanged() {
		this.#renderList();
		this.#announce();
	}

	/** Tells the page how many sessions are unread (for its title) and whether one waits for an answer (for the mascot). */
	#announce() {
		const waiting = this.#sessions.some(
			(s) => !s.archived && sessionState(s) === "waiting",
		);
		this.dispatchEvent(new CustomEvent("fox-waiting", { detail: waiting }));
		const n = this.#sessions.filter(this.#unread).length;
		if (n === this.#told) return;
		this.#told = n;
		this.dispatchEvent(new CustomEvent("fox-unread", { detail: n }));
	}

	/**
	 * The page's route (#/chat, #/chat/new, #/chat/<id>): show that session
	 * or the New chat form, unless it already shows. A transcript is fetched by
	 * `refresh()` when offline now.
	 */
	show(id: string | undefined, compose = false) {
		if (id === this.#selected && compose === this.#compose && !this.#closing)
			return;
		this.open(id, this.conn?.anyOnline === true, compose);
	}

	/** A click in here: write the route; already there, open it afresh. */
	#go(id: string | undefined) {
		if (navigate(routeHash({ tab: "chat", session: id }))) return;
		this.open(id);
		// As the page does for a new route: the list may be older than the
		// session's newest output, which gives no hint.
		if (id) void this.refresh();
	}

	/**
	 * Show a session (undefined: the 新對話 form beside the list; a phone shows
	 * the list, or with `compose` the form).
	 */
	open(id: string | undefined, fetch = true, compose = false) {
		// A fresh transcript gets a fresh pane, even for the same session;
		// what was typed for it stays.
		const open = this.#chat;
		const typed =
			id && open?.sessionId === id
				? { text: open.input.value, images: open.attach.images }
				: undefined;
		const draft = mergeDraft(typed, id ? this.#drafts.get(id) : undefined);
		if (id) this.#drafts.delete(id);
		this.#closing = undefined;
		// Only the open pane's transcript says what claude read; a message
		// left in another session is no longer this page's to take back.
		for (const [k, o] of this.#outgoing)
			if (o.sessionId !== id) this.#outgoing.delete(k);
		this.#selected = id;
		this.#compose = compose;
		this.#transcript = id ? new Transcript() : undefined;
		this.#chat = undefined;
		this.#render();
		if (this.#chat) {
			const problem = this.#fillBox(this.#chat, draft);
			if (problem) this.#toasts.error(problem);
		}
		this.#seen();
		if (id && fetch) void this.#catchUp();
	}

	/** Unpaired: forget the list and the open session (the title loses its count). */
	reset() {
		this.#sessions = [];
		this.#announce();
		this.#selected = undefined;
		this.#compose = false;
		this.#transcript = undefined;
		this.#closing = undefined;
		this.#render();
	}

	/** A runner, or the hub, came or went. */
	statusChanged() {
		this.#toasts.reconnecting(!this.conn.connected);
		const on = this.#selected && this.conn.runnerOf(this.#selected);
		if (!on || this.conn.usable(on)) return;
		this.#cutAt = performance.now();
		this.#renderChat();
	}

	/** A verified runner message; `from` = the runner that signed it. */
	runnerMsg(m: RunnerMsg, from: RunnerId) {
		switch (m.type) {
			case "session.event": {
				const { sessionId, seq, event } = m.body;
				if (sessionId !== this.#selected || !this.#transcript) return;
				// Only the runner the session is on writes its transcript.
				if (this.conn.runnerOf(sessionId) !== from) return;
				this.#chat?.activity.heard(seq, performance.now());
				// Not opened yet: its newest part comes first.
				if (
					this.#transcript.first === undefined ||
					this.#transcript.add(seq, event) === "gap"
				)
					void this.#catchUp();
				else this.#renderChat();
				return;
			}
			case "session.exit":
				this.#lostOutgoing(m.body.sessionId);
				return;
			case "session.state":
				this.#update(m.body.sessionId, m.body.session, from);
				return;
		}
	}

	#session(): SessionInfo | undefined {
		return this.#sessions.find((x) => x.sessionId === this.#selected);
	}
	#running(): boolean {
		return this.#session()?.running === true;
	}

	/**
	 * Load the chat's newest part or, once it is open, what came after the
	 * loaded part, page by page.
	 */
	async #catchUp() {
		const id = this.#selected;
		const t = this.#transcript;
		if (!id || !t) return;
		// Not known on any runner yet (a page opened on its link): the list
		// load says where it is, then catches up (#44).
		const on = this.conn.runnerOf(id);
		if (!on) return;
		if (this.#fetching) {
			this.#again = true;
			return;
		}
		this.#fetching = true;
		this.#again = false;
		try {
			for (;;) {
				const opening = t.first === undefined;
				const h = await this.conn.read<SessionHistory, "session.history">(
					"session.history",
					opening
						? { sessionId: id, before: "end" }
						: { sessionId: id, fromSeq: t.nextSeq },
					on,
				);
				if (this.#transcript !== t) return;
				if (opening) t.open(h);
				else for (const e of h.events) t.add(e.seq, e.event);
				this.#renderChat();
				if (opening || !h.more) break;
			}
			const ended = this.#ended;
			if (ended && !this.#again) {
				this.#ended = undefined;
				if (ended.id === id) this.#lostOutgoing(id, ended.at);
			}
		} catch (e) {
			this.#readFailed(e);
		} finally {
			this.#fetching = false;
			// Also after the early return above: a session picked mid-fetch waits here.
			if (this.#again && this.#reachable()) void this.#catchUp();
		}
	}

	/** Says why a read of the chat failed; one cut off is read again, so it says nothing. */
	#readFailed(e: unknown) {
		if (!(e instanceof ReadCutOff)) this.#toasts.error((e as Error).message);
	}

	/** Load older messages while the owner is near the top of the loaded ones. */
	async #loadOlder() {
		const t = this.#transcript;
		const id = this.#selected;
		if (!t || !id || this.#loadingOlder === t) return;
		const wanted = () => {
			const box = this.#chat?.items;
			return (
				this.#transcript === t &&
				box !== undefined &&
				// 0 while the chat is not on screen (another tab).
				box.scrollTop < box.clientHeight * OLDER_SCREENS
			);
		};
		this.#loadingOlder = t;
		try {
			while (t.first && wanted()) {
				// Out of reach: the list load after it is back comes here again.
				const on = this.#reachable();
				if (!on) return;
				const h = await this.conn.read<SessionHistory, "session.history">(
					"session.history",
					{ sessionId: id, before: t.first },
					on,
				);
				if (this.#transcript !== t) return;
				this.#renderOlder(t.prepend(h.events));
				this.#renderChat();
				// Scroll anchoring moves scrollTop when the next frame is laid out.
				await nextFrame();
				await nextFrame();
			}
		} catch (e) {
			this.#readFailed(e);
		} finally {
			if (this.#loadingOlder === t) this.#loadingOlder = undefined;
		}
	}

	// ---- rendering ----

	#render() {
		if (!this.#built) return;
		this.#renderList();
		if (!this.#selected && !this.#closing) {
			this.#newPane ??= this.#makeNewPane();
			// Runners approved, renamed or revoked since it was made (FOX-106).
			const sel = this.#newPane.querySelector<HTMLSelectElement>(
				"select[name=runner]",
			);
			if (sel) fillRunnerSelect(sel, this.#chatRunners());
			const agent =
				this.#newPane.querySelector<HTMLSelectElement>("select[name=agent]");
			if (sel && agent)
				fillAgentSelect(
					agent,
					this.#chatRunners().find((r) => r.id === sel.value),
				);
		}
		const pane = this.#closing
			? this.#closeReview
			: this.#selected
				? this.#chatPane(this.#selected).root
				: (this.#newPane as HTMLElement);
		if (this.#closing) this.#closeReview.review = this.#closing;
		if (!this.#selected || this.#closing) this.#chat = undefined;
		if (this.#selected || this.#closing) this.#newPane = undefined;
		this.#layout.classList.toggle(
			"has-chat",
			Boolean(this.#selected || this.#closing || this.#compose),
		);
		if (this.#list.nextElementSibling !== pane) {
			this.#list.nextElementSibling?.remove();
			this.#layout.append(pane);
		}
		this.#updateHead();
		this.#renderChat();
	}

	#renderList() {
		if (!this.#built) return;
		this.#sessionList.runnerName = (id) => this.conn.nameOf(id);
		this.#sessionList.planning = this.#planning;
		this.#sessionList.update(this.#sessions, this.#selected, this.#unread);
	}

	/**
	 * The runners 新對話 offers: those that take new chats (FOX-121), in
	 * order; whatever the repo (FOX-167: the repo setting only steers Auto).
	 */
	#chatRunners() {
		return runnersInOrder(this.conn.runners, this.conn.order).filter(
			(r) => r.caps.chat,
		);
	}

	#makeNewPane(): HTMLElement {
		const chat = this;
		const pane = newSessionPane({
			store: this.store,
			get repos() {
				return chat.repos;
			},
			runners: () => this.#chatRunners(),
			back: () => this.#go(undefined),
			create: async (body) => {
				try {
					const r = await this.conn.request<
						{ sessionId: string },
						"session.create"
					>("session.create", body, body.runner);
					this.#toasts.error("");
					// Its own page is done with: back goes to the list (FOX-139).
					const done =
						location.hash === routeHash({ tab: "chat", compose: true });
					navigate(routeHash({ tab: "chat", session: r.sessionId }), done);
					void this.refresh();
				} catch (e) {
					this.#toasts.error((e as Error).message);
					throw e;
				}
			},
		});
		// Its images (FOX-95): why one was refused, gone once they change.
		pane.addEventListener("fox-attach-error", (e) =>
			this.#toasts.error(e.detail),
		);
		pane.addEventListener("fox-attach-change", () => this.#toasts.error(""));
		return pane;
	}

	#chatPane(sessionId: string): ChatPane {
		if (this.#chat?.sessionId === sessionId) return this.#chat;
		const input = el("textarea", { rows: "1" });
		const send = el("button.primary.send", { type: "submit" });
		const attach = el("fox-attach");
		attach.pasteFrom(input);
		input.addEventListener("input", () => this.#updateSend());
		attach.addEventListener("fox-attach-change", () => {
			// A refusal's reason is old news once the box changed.
			this.#toasts.error("");
			this.#updateSend();
		});
		attach.addEventListener("fox-attach-error", (e) =>
			this.#toasts.error(e.detail),
		);
		const composer = new Composer(input, {
			commands: () => this.#slashCommands(sessionId),
		});
		// 送出 is off for a / message with images, so the form sends nothing
		// on Ctrl/⌘+Enter: say why, as the toast did before. After the
		// composer's handler: a key it used to complete is not this.
		input.addEventListener("keydown", (e) => {
			if (
				e.key === "Enter" &&
				(e.ctrlKey || e.metaKey) &&
				!e.defaultPrevented &&
				slashWithImages(input.value, attach.images)
			)
				this.#toasts.error(SLASH_WITH_IMAGES);
		});
		// Not awaited: the chat keeps 送出 off itself while a send is out
		// (#composing, #updateSend), which also knows when claude takes nothing.
		const form = el(
			"fox-form",
			{},
			el(
				"div.composer",
				{},
				attach,
				el("div.composer-field", {}, input, composer.menu),
				send,
			),
		);
		form.submit = () => {
			void this.#submit();
		};
		const back = backButton(() => this.#go(undefined));
		const close = el(
			"button.close.small",
			{
				title: "End claude; the worktree is deleted only when clean and merged",
			},
			"Close",
		);
		close.onclick = () => void busyUntil(close, this.#close());
		const closeAll = el(
			"button.close.small",
			{ title: "This manager and its workers" },
			"Close all…",
		);
		closeAll.onclick = () => void this.#reviewClose(sessionId);
		const archive = el("fox-confirm", {
			label: "Archive",
			confirm: "Confirm archive",
			cancel: "Cancel",
			variant: "danger",
			small: true,
			title:
				"Hide it from the list (a manager with its workers); worktrees as Close treats them",
		});
		archive.addEventListener("fox-confirm", (e) =>
			answer(e, this.#archive([sessionId])),
		);
		const restore = el("button.archive.small", {}, "Unarchive");
		restore.onclick = () =>
			void busyUntil(restore, this.#archive([sessionId], true));
		const mark = el(
			"button.mark.small",
			{
				title:
					"Marked chats stay on top of the list whatever the filters, and are never deleted by the cleanup",
			},
			"Mark",
		);
		mark.onclick = () => void busyUntil(mark, this.#toggleMark());
		const allowTickets = el(
			"button.allow-tickets.small",
			{
				title:
					"Let this chat record ticket drafts for the rest of the session (it gets the drafting rules and is asked to draft now)",
			},
			"Allow tickets",
		);
		allowTickets.onclick = () =>
			void busyUntil(allowTickets, this.#allowTickets());
		const title = el("strong");
		const runner = runnerTag();
		const sub = el("span.sub");
		const outbox = el("div.outbox");
		const items = el("div.items", {}, outbox);
		items.addEventListener("scroll", () => void this.#loadOlder());
		const statusText = el("span");
		const activity = el("fox-activity", { hidden: true });
		const background = el("span.bg-tasks", { hidden: true });
		const interrupt = el(
			"button.interrupt.small",
			{ title: "Stop this turn; claude stays and waits for you" },
			"Interrupt",
		);
		interrupt.onclick = () => void busyUntil(interrupt, this.#interrupt());
		const status = el(
			"div.busy",
			{ hidden: true },
			statusText,
			activity,
			background,
			interrupt,
		);
		const root = el(
			"section.pane.chat",
			{},
			el(
				"div.chat-head",
				{},
				back,
				runner,
				title,
				sub,
				el(
					"span.head-actions",
					{},
					mark,
					allowTickets,
					archive,
					restore,
					closeAll,
					close,
				),
			),
			items,
			status,
			form,
		);
		this.#rendered = 0;
		this.#chat = {
			sessionId,
			root,
			runner,
			title,
			sub,
			close,
			closeAll,
			archive,
			restore,
			mark,
			allowTickets,
			items,
			outbox,
			status,
			statusText,
			activity,
			background,
			interrupt,
			input,
			attach,
			send,
			composer,
			cards: new Map(),
		};
		for (const o of this.#outgoing.values())
			if (o.sessionId === sessionId) outbox.append(o.node);
		return this.#chat;
	}

	/** What the list says about the open session, put into its pane in place. */
	#updateHead() {
		const c = this.#chat;
		if (!c) return;
		const s = this.#session();
		// An ended session still takes messages: the runner resumes it.
		const ended = s?.running === false;
		const gone = s?.worktree?.removed === true;
		setText(c.title, s?.title ?? "");
		const on = s?.runner ?? this.conn.runnerOf(c.sessionId);
		setText(c.runner, on ? this.conn.nameOf(on) : "");
		setText(
			c.sub,
			s?.worktree
				? `${s.worktree.branch} ← ${s.worktree.base}`
				: (s?.cwd ?? ""),
		);
		setText(c.send, ended ? "Resume" : "Send");
		c.input.placeholder = gone
			? "The worktree is gone: start a new chat"
			: ended
				? "Ended: sending resumes this session (Ctrl+Enter)"
				: "Reply… (Ctrl+Enter sends)";
		c.close.hidden = !s?.running && (!s?.worktree || gone);
		c.closeAll.hidden = !s?.manager;
		// Only an ended session can be 封存ed; a 封存ed one can come back.
		const archivable = s?.running === false;
		c.archive.hidden = !archivable || !!s?.archived;
		if (c.archive.hidden) c.archive.reset();
		c.restore.hidden = !archivable || !s?.archived;
		c.mark.hidden = !s || !!s.parent;
		setText(c.mark, s?.marked ? "Unmark" : "Mark");
		c.allowTickets.hidden = s?.ticketAccess !== "available";
		// Only between turns: the grant restarts claude with the drafting rules.
		c.allowTickets.disabled = !!(s?.busy || s?.waiting || s?.setup);
		const live = this.#running();
		for (const card of c.cards.values()) card.live = live;
	}

	/** A page left open past midnight: yesterday's times get their date. */
	#newDay() {
		const day = new Date().toDateString();
		if (day === this.#day) return;
		this.#day = day;
		if (this.#chat) redate(this.#chat.items);
	}

	/**
	 * Put the transcript's first `count` items, just loaded, on screen above
	 * the rest; question cards already there stay and get the others around them.
	 */
	#renderOlder(count: number) {
		const t = this.#transcript;
		const c = this.#chat;
		// No pane (the Close all review shows): the next one draws everything.
		if (!t || !c) return;
		const box = c.items;
		const atBottom = isAtBottom(box);
		// Read before anything is added: a question at the top stays at the top
		// as long as what loads came after it.
		const top = box.scrollTop === 0 ? box.firstElementChild : null;
		const was = top?.getBoundingClientRect().top ?? 0;
		let next = box.firstChild;
		for (const item of t.items.slice(0, count)) {
			const card = item.kind === "ask" && c.cards.get(item.requestId);
			if (card) {
				next = card.nextSibling;
				continue;
			}
			box.insertBefore(this.#itemNode(c, item), next);
			this.#rendered++;
		}
		// Elsewhere the browser's scroll anchoring keeps what is read in place;
		// at the very top it does not.
		if (atBottom) box.scrollTop = box.scrollHeight;
		else if (top) box.scrollTop += top.getBoundingClientRect().top - was;
	}

	#itemNode(c: ChatPane, item: ChatItem): HTMLElement {
		if (item.kind !== "ask") {
			const node = renderItem(item);
			if (item.kind === "assistant" && c.repo)
				void this.keywords?.mark([node], c.repo);
			return node;
		}
		const card = el("fox-ask-card");
		card.live = this.#running();
		card.item = item;
		c.cards.set(item.requestId, card);
		return card;
	}

	/** Append items not yet on screen; attach late tool results and answers. */
	#renderChat() {
		const t = this.#transcript;
		const c = this.#chat;
		if (!t || !c) return;
		this.#newDay();
		const box = c.items;
		const atBottom = isAtBottom(box);
		const session = this.#session();
		const live = session?.running === true;
		const repo = this.#repos.find((r) => r.path === session?.repo)?.name;
		if (repo && repo !== c.repo) {
			c.repo = repo;
			void this.keywords?.mark(
				[...box.querySelectorAll(".msg.assistant")],
				repo,
			);
		}
		for (const item of t.items.slice(this.#rendered))
			box.insertBefore(this.#itemNode(c, item), c.outbox);
		this.#rendered = t.items.length;
		for (const item of t.items) {
			if (item.kind === "ask" && item.outcome) {
				const card = c.cards.get(item.requestId);
				if (card) card.item = item;
			}
			if (item.kind !== "tool" || !item.result) continue;
			const d = box.querySelector<HTMLElement>(
				`details[data-tool="${CSS.escape(item.id)}"]`,
			);
			if (d) fillToolResult(d, item);
		}
		this.#settleOutgoing(t, c.sessionId);
		// A session that died mid-turn is not in one any more, and an
		// interrupted question gets no answer.
		const asking = Boolean(t.pendingAsk());
		const inTurn = live && (t.busy || asking);
		const waiting = live && asking;
		c.status.hidden = !live;
		c.interrupt.hidden = !inTurn;
		// The transcript says whether a turn runs (a result hides it at once);
		// the runner's list says what it does and since when.
		const doing = inTurn && !waiting ? session?.activity : undefined;
		// Lines written while the runner was out of reach are unknown until it
		// says what the session does now.
		const at = (session && this.#arrived.get(session)) ?? 0;
		c.activity.show(doing, at, at > this.#cutAt ? t.nextSeq - 1 : undefined);
		c.statusText.hidden = Boolean(doing);
		const plan = this.#planning[c.sessionId];
		showText(c.background, backgroundLabel(session?.backgroundTasks));
		setText(
			c.statusText,
			waiting
				? "Claude is waiting for your answer above"
				: inTurn
					? "Claude is working…"
					: plan
						? planningLabel(plan)
						: "Idle",
		);
		// claude does not read messages while it waits (the runner refuses them
		// too); a removed worktree takes none at all.
		const gone = session?.worktree?.removed === true;
		c.input.disabled = waiting || gone;
		c.attach.disabled = c.input.disabled || this.#composing;
		this.#updateSend();
		if (atBottom) box.scrollTop = box.scrollHeight;
		void this.#loadOlder();
	}

	/** 送出 is greyed out while claude takes nothing, and for a / message with images. */
	#updateSend() {
		const c = this.#chat;
		if (!c) return;
		const slashImages = slashWithImages(c.input.value, c.attach.images);
		// A disabled box: claude takes nothing now (a question waits, no worktree).
		c.send.disabled = c.input.disabled || this.#composing || slashImages;
		if (slashImages) c.send.title = SLASH_WITH_IMAGES;
		else c.send.removeAttribute("title");
	}

	// ---- actions ----

	async #submit() {
		const c = this.#chat;
		if (!c || this.#composing) return;
		const text = c.input.value.trim();
		const images = c.attach.images;
		if (!text && !images.length) return;
		const problem = sendProblem(text, images);
		if (problem) return this.#toasts.error(problem);
		const body = {
			sessionId: c.sessionId,
			text,
			uuid: crypto.randomUUID(),
			...(images.length > 0 && { images }),
		};
		this.#composing = true;
		c.send.disabled = c.attach.disabled = true;
		// Before the send: its echo may come before the ack.
		const o = this.#addOutgoing(c, body.uuid, text, images);
		try {
			await this.conn.request("session.send", body);
			o.sentAt = Date.now();
			if (o.withdraw) o.withdraw.disabled = false;
			// A pane opened afresh for this session meanwhile took the box over.
			const now = this.#chat?.sessionId === c.sessionId ? this.#chat : c;
			for (const p of new Set([c, now])) {
				if (p.input.value.trim() === text) p.input.value = "";
				p.attach.images = p.attach.images.filter((i) => !images.includes(i));
			}
			this.#toasts.error("");
			// The list follows from the runner's session.state hint (also on a resume).
		} catch (e) {
			// Not sent; the text is still in the box.
			this.#dropOutgoing(o);
			this.#toasts.error((e as Error).message);
		} finally {
			this.#composing = false;
			this.#renderChat();
		}
	}

	#addOutgoing(
		c: ChatPane,
		uuid: string,
		text: string,
		images: ImageAttachment[],
	): Outgoing {
		const withdraw = el(
			"button.withdraw.small",
			{ title: "Claude has not read it yet: take it back to edit" },
			"Withdraw",
		);
		withdraw.onclick = () => void busyUntil(withdraw, this.#withdraw(uuid));
		// Until the ack its text and images are still in the box.
		withdraw.disabled = true;
		const node = el(
			"div.msg.user.pending",
			{ "data-uuid": uuid },
			el("div", {}, text),
			images.length > 0 && thumbs(images),
			el("div.meta", {}, "Sent, waiting for Claude to read it ", withdraw),
		);
		const o: Outgoing = {
			uuid,
			sessionId: c.sessionId,
			text,
			images,
			node,
			withdraw,
		};
		this.#outgoing.set(uuid, o);
		c.outbox.append(node);
		return o;
	}

	/** Echoed messages leave the outbox; read ones can no longer be taken back. */
	#settleOutgoing(t: Transcript, sessionId: string) {
		for (const [uuid, o] of this.#outgoing) {
			if (o.sessionId !== sessionId) continue;
			if (t.echoed.has(uuid)) {
				this.#dropOutgoing(o);
			} else if (t.read.has(uuid)) this.#unwithdrawable(o);
		}
	}

	#dropOutgoing(o: Outgoing) {
		o.node.remove();
		this.#outgoing.delete(o.uuid);
	}

	#unwithdrawable(o: Outgoing) {
		o.withdraw?.parentElement?.replaceChildren("Claude has read it");
		o.withdraw = undefined;
	}

	/** 撤回: take back a message claude has not read; it goes back into the box. */
	async #withdraw(uuid: string) {
		const o = this.#outgoing.get(uuid);
		// Not acked yet: its text and images are still in the box.
		if (!o?.withdraw) return;
		try {
			const r = await this.conn.request<SessionWithdrawn, "session.withdraw">(
				"session.withdraw",
				{ sessionId: o.sessionId, uuid },
			);
			if (!r.withdrawn) {
				this.#unwithdrawable(o);
				this.#toasts.error("Cannot withdraw: Claude has already read it");
				return;
			}
			this.#toasts.error(this.#takeBack([o]) ?? "");
		} catch (e) {
			this.#toasts.error((e as Error).message);
		}
	}

	/**
	 * claude ended with messages it never read: they are gone with it (a
	 * resume does not send them), so they come back like a withdrawn one.
	 */
	#lostOutgoing(sessionId: string, sentBefore = Number.POSITIVE_INFINITY) {
		const lost = [...this.#outgoing.values()].filter(
			(o) =>
				o.sessionId === sessionId &&
				o.withdraw &&
				o.sentAt !== undefined &&
				o.sentAt < sentBefore,
		);
		if (!lost.length) return;
		const problem = this.#takeBack(lost);
		this.#toasts.error(
			["claude ended: unread messages were taken back", problem]
				.filter(Boolean)
				.join("; "),
		);
	}

	/**
	 * Out of the chat and back into the session's box; with another pane
	 * open, the text is kept as that session's draft. Returns why the box's
	 * images can no longer be sent, if they cannot.
	 */
	#takeBack(list: Outgoing[]): string | undefined {
		let problem: string | undefined;
		for (const o of list) {
			this.#dropOutgoing(o);
			const c = this.#chat;
			if (c?.sessionId === o.sessionId) {
				problem = this.#fillBox(c, o) ?? problem;
			} else {
				this.#drafts.set(
					o.sessionId,
					mergeDraft(this.#drafts.get(o.sessionId), o),
				);
			}
		}
		return problem;
	}

	/**
	 * Text and images back into the box, after what is there. More images
	 * than one message may hold stay; then it says why.
	 */
	#fillBox(c: ChatPane, d: Draft): string | undefined {
		if (!d.text && !d.images.length) return undefined;
		c.input.value = joinLines(c.input.value, d.text);
		if (d.images.length)
			c.attach.images = [...new Set([...c.attach.images, ...d.images])];
		this.#updateSend();
		const problem = d.images.length ? imageProblem(c.attach.images) : undefined;
		return problem && `${problem}; remove some before sending`;
	}

	/** 中斷: stop the turn in flight; claude stays and waits for the owner. */
	async #interrupt() {
		const sessionId = this.#chat?.sessionId;
		if (!sessionId) return;
		try {
			await this.conn.request("session.interrupt", { sessionId });
			this.#toasts.error("");
		} catch (e) {
			this.#toasts.error((e as Error).message);
		}
	}

	/** Allow tickets (FOX-145): the runner grants it and sends the drafting message. */
	async #allowTickets() {
		const sessionId = this.#chat?.sessionId;
		if (!sessionId) return;
		try {
			await this.conn.request("session.allowTickets", { sessionId });
			this.#toasts.error("");
		} catch (e) {
			this.#toasts.error((e as Error).message);
		}
	}

	async #answer(card: FoxAskCard, a: AskAnswer) {
		const sessionId = this.#chat?.sessionId;
		if (!sessionId) return;
		try {
			await this.conn.request("session.answer", {
				sessionId,
				requestId: a.requestId,
				decision: a.decision,
				...(a.answers ? { answers: a.answers } : {}),
				...(a.decision === "deny" ? { message: "The user skipped this." } : {}),
			});
			this.#toasts.error("");
			card.sent();
			void this.refresh();
		} catch (e) {
			card.failed();
			this.#toasts.error((e as Error).message);
		}
	}

	/** The session cwd's slash commands; kept a minute (the runner caches 5). */
	#slashCommands(sessionId: string): Promise<SlashCommand[]> {
		const hit = this.#slash.get(sessionId);
		if (hit && Date.now() - hit.at < 60_000) return hit.list;
		const list = this.conn
			.request<SessionCommands, "session.commands">("session.commands", {
				sessionId,
			})
			.then((r) => r.commands);
		this.#slash.set(sessionId, { at: Date.now(), list });
		list.catch(() => this.#slash.delete(sessionId));
		return list;
	}

	async #close() {
		const sessionId = this.#selected;
		if (!sessionId) return;
		let msg = "";
		try {
			const r = await this.conn.request<SessionClosed, "session.close">(
				"session.close",
				{ sessionId },
			);
			if (r.worktree && !r.worktree.removed)
				msg = `Worktree kept: ${r.worktree.reason ?? ""}`;
		} catch (e) {
			msg = (e as Error).message;
		}
		await this.refresh();
		if (msg) this.#toasts.error(msg);
	}

	/**
	 * 封存 each of `ids` (a manager with its workers) one by one, or bring
	 * them back (`restore`); then the list, and what was kept or failed.
	 */
	async #archive(ids: string[], restore = false) {
		const said: string[] = [];
		// What it did so far is seen: it does not blink once restored.
		if (!restore)
			for (const s of this.#sessions)
				if (ids.includes(s.sessionId) || (s.parent && ids.includes(s.parent)))
					this.#reads?.mark(s);
		for (const sessionId of ids) {
			try {
				const r = await this.conn.request<SessionArchived, "session.archive">(
					"session.archive",
					{ sessionId, ...(restore && { restore }) },
				);
				for (const it of r.items)
					if (it.worktree && !it.worktree.removed)
						said.push(
							`"${it.title || it.sessionId.slice(0, 8)}": worktree kept: ${it.worktree.reason ?? ""}`,
						);
			} catch (e) {
				said.push((e as Error).message);
			}
		}
		// An open one stays open, off the list, with 取消封存 to undo it.
		await this.refresh();
		if (said.length) this.#toasts.error(said.join("\n"));
	}

	/** Mark the open session, or take its mark off (FOX-283). */
	async #toggleMark() {
		const s = this.#session();
		if (!s) return;
		let msg = "";
		try {
			await this.conn.request("session.mark", {
				sessionId: s.sessionId,
				marked: !s.marked,
			});
		} catch (e) {
			msg = (e as Error).message;
		}
		await this.refresh();
		if (msg) this.#toasts.error(msg);
	}

	/** Step 1 of 全部關閉: show what closing would affect. */
	async #reviewClose(scope: string | undefined) {
		this.#closing = { scope, busy: true };
		this.#render();
		try {
			const r = await this.conn.request<SessionInspect, "session.inspect">(
				"session.inspect",
				scope ? { sessionId: scope } : {},
			);
			if (this.#closing?.scope !== scope) return;
			this.#closing = { scope, items: r.items, busy: false };
		} catch (e) {
			this.#closing = undefined;
			this.#toasts.error((e as Error).message);
		}
		this.#render();
	}

	/** Step 2: close each idle session in order (workers before managers). */
	async #confirmClose() {
		const c = this.#closing;
		if (!c?.items || c.busy) return;
		c.busy = true;
		this.#render();
		const results: string[] = [];
		for (const item of c.items) {
			const name = item.title || item.sessionId.slice(0, 8);
			if (!closable(item)) {
				results.push(`Skipped "${name}": ${stateLabel(item.state)}`);
				continue;
			}
			try {
				const r = await this.conn.request<SessionClosed, "session.close">(
					"session.close",
					{ sessionId: item.sessionId },
				);
				results.push(
					!r.worktree
						? `Closed "${name}"`
						: r.worktree.removed
							? `Closed "${name}", worktree deleted`
							: `Closed "${name}", worktree kept: ${r.worktree.reason ?? ""}`,
				);
			} catch (e) {
				results.push(`"${name}" failed: ${(e as Error).message}`);
			}
		}
		if (this.#closing !== c) return;
		this.#closing = { ...c, results, busy: false };
		await this.refresh();
	}
}

customElements.define("fox-chat", FoxChat);

declare global {
	interface HTMLElementTagNameMap {
		"fox-chat": FoxChat;
	}
	interface HTMLElementEventMap {
		/** How many sessions are unread on this device. */
		"fox-unread": CustomEvent<number>;
		/** Whether a session waits for the owner's answer; fired on every look, changed or not. */
		"fox-waiting": CustomEvent<boolean>;
	}
}
