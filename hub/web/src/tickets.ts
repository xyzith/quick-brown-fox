import type {
	DeviceConn,
	FollowupView,
	ImageAttachment,
	Repo,
	Ticket,
	TicketMatches,
	TicketRow,
	TicketStatus,
} from "../../../shared/src/index.ts";
import {
	approvalNote,
	followupOf,
	followupPrompt,
	followupViewsOf,
	imagesHash,
	overruleNotes,
	plannedIn,
	ticketRef,
	triagePrompt,
	withAnswerImages,
} from "../../../shared/src/index.ts";
import { type Api, api } from "./api.ts";
import { copyCodeOnClick, copyText } from "./code-copy.ts";
import { answer, BusyKeys, el, icon, pageVersion, reconcile } from "./dom.ts";
import type { FollowupActionDetail } from "./followup.ts";
import type { KeywordStore } from "./keyword-store.ts";
import "./followups.ts";
import type { FoxFollowups } from "./followups.ts";
import { oneAtATime } from "./one-at-a-time.ts";
import { rememberRepo, repoCwd, type Store } from "./repos.ts";
import { navigate, routeHash } from "./router.ts";
import { startPlanner } from "./start-planner.ts";
import "./ticket-detail.ts";
import type {
	FoxTicketDetail,
	TicketActionDetail,
	TicketDetail,
} from "./ticket-detail.ts";
import "./ticket-form.ts";
import type { FoxTicketForm, TicketSpecEdit } from "./ticket-form.ts";
import "./ticket-list.ts";
import "./ticket-new.ts";
import { emit, type RunnerBoard } from "./ticket-util.ts";
import { ToastFeed } from "./toast-feed.ts";

type Mode =
	| { m: "list" }
	| { m: "view"; id: number }
	| { m: "edit"; id: number }
	| { m: "new" }
	| { m: "followups" };

const INTRO =
	"Press + New ticket and say what you want: a planner talks it through with you and writes a draft with a story and acceptance criteria. Once approved (signed by this device), auto-start picks the highest priority first, then the earliest approved; you can also press Start. If the spec changed after approval, the runner refuses to start it. Progress, blockers, decisions made for you and test results are recorded on the ticket.";

/**
 * <fox-tickets>: the 工單 tab. Holds the data (/admin/api/tickets, the hub
 * is the only source of truth) and which pane shows: the list
 * (<fox-ticket-list>) on the left, and on the right a ticket
 * (<fox-ticket-detail>), the draft editor (<fox-ticket-form>) or ＋ 新工單
 * (<fox-ticket-new>), or the follow-ups of all tickets (<fox-followups>). The
 * page sets `conn` and `store`, calls `show(id?, followups?)` with the route
 * (#/tickets, #/tickets/FOX-<id>, #/tickets/followups; going somewhere in here writes
 * the hash, the draft editor has none of its own), `load()` to reload,
 * `changed(id)` on the hub's {t:"tickets"} hint and
 * `runnerChanged(back)` when the runner status moves; the element fires
 * `fox-open-session` (a session id) for the page to show.
 *
 * Every hint reloads and every pane is updated in place; a pane element is
 * replaced only when the owner goes somewhere else, so nothing being typed
 * is lost to an update.
 */
export class FoxTickets extends HTMLElement {
	conn!: DeviceConn;
	store!: Store;
	keywords?: KeywordStore;
	/** Given every loaded ticket list; the header counts from it (FOX-367). */
	onList?: (list: TicketRow[]) => void;
	/** The hub's repo list, passed to the list, the editor and ＋ 新工單. */
	get repos() {
		return this.#repos;
	}
	set repos(r: readonly Repo[]) {
		this.#repos = r;
		this.#nav.repos = r;
		if ("repos" in this.#pane) this.#pane.repos = r;
		this.#render();
	}
	#repos: readonly Repo[] = [];
	#built = false;
	#api: Api;
	#list: TicketRow[] = [];
	#mode: Mode = { m: "list" };
	/** The search box's text, and what the hub last found for it. */
	#query = "";
	#found?: TicketMatches;
	/** As last read; only while their page shows. */
	#followups?: FollowupView[];
	/** The open ticket; without `list` until the first load of it has the list too. */
	#detail?: TicketDetail & { list?: TicketRow[] };
	/** The hub has no ticket by the id the route names. */
	#missing?: number;
	/**
	 * The last action's error, which every reload clears, and the forms'
	 * problems, which a reload keeps (a hint never takes the reason off a
	 * red frame; FOX-86).
	 */
	readonly #toasts = new ToastFeed(this);
	/** The action running now, if any. */
	#busy?: Promise<void>;
	/** The follow-ups whose planner is starting, by ticket and follow-up. */
	readonly #drafts = new BusyKeys();
	/** Loads begun, and the oldest one whose answer may still be shown. */
	#asked = 0;
	#oldest = 0;
	/** The hub runs newer web code than this page (a deploy since it loaded). */
	#stale = false;
	readonly #layout = el("div.layout.tickets");
	readonly #nav = el("fox-ticket-list");
	#pane: HTMLElement = el("section.pane.new");
	/** Which mode `#pane` was made for. */
	#paneKey = "";

	constructor() {
		super();
		this.#api = api("/admin/api/tickets", {
			onResponse: (res) => {
				const v = res.headers?.get?.("X-Fox-Version");
				const mine = pageVersion();
				if (v && mine && v !== mine && !this.#stale) {
					this.#stale = true;
					this.#nav.stale = true;
				}
			},
		});
		this.addEventListener("fox-ticket-open", (e) => {
			if (!navigate(routeHash({ tab: "tickets", ticket: e.detail })))
				this.#go({ m: "view", id: e.detail });
		});
		this.addEventListener("fox-ticket-edit", (e) =>
			this.#go({ m: "edit", id: e.detail }),
		);
		this.addEventListener("fox-ticket-search", (e) => {
			this.#query = e.detail;
			if (this.#query) return void this.#search();
			this.#found = undefined;
			this.#render();
		});
		this.addEventListener("fox-ticket-new", () => {
			// Not a route of its own: #/tickets, which show() leaves as it is.
			navigate(routeHash({ tab: "tickets" }));
			this.#go({ m: "new" });
		});
		this.addEventListener("fox-ticket-back", () => {
			if (!navigate(routeHash({ tab: "tickets" }))) this.#go({ m: "list" });
		});
		this.addEventListener("fox-ticket-action", (e) =>
			answer(e, this.#do(e.detail)),
		);
		this.addEventListener("fox-followup-action", (e) =>
			answer(e, this.#doFollowup(e.detail)),
		);
		this.addEventListener("fox-ticket-save", (e) =>
			answer(e, this.#save(e.detail)),
		);
		this.addEventListener("fox-ticket-plan", (e) => answer(e, this.#plan(e)));
		this.addEventListener("fox-triage", (e) =>
			answer(e, this.#triage(e.detail)),
		);
		// ＋ 新工單's images (FOX-95): why one was refused, gone once they change.
		this.addEventListener("fox-attach-error", (e) =>
			this.#toasts.error(e.detail),
		);
		this.addEventListener("fox-copy", (e) => copyText(e.detail, this.#toasts));
		this.addEventListener("fox-attach-change", () => this.#toasts.error(""));
	}

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.#nav.store = this.store;
		copyCodeOnClick(this, this.#toasts);
		this.replaceChildren(this.#layout, this.#toasts.toast);
		this.#render();
	}

	/**
	 * The route: a ticket (its editor, if that is open for it, stays) or the
	 * list (＋ 新工單, if open, stays), or the follow-ups. Reloads either way.
	 */
	show(id: number | undefined, followups = false) {
		const m = this.#mode;
		if (followups) {
			if (m.m !== "followups") this.#go({ m: "followups" });
			void this.load();
			return;
		}
		const here =
			id === undefined
				? m.m === "list" || m.m === "new"
				: (m.m === "view" || m.m === "edit") && m.id === id;
		if (!here) this.#go(id === undefined ? { m: "list" } : { m: "view", id });
		// #go loads a ticket it opens itself.
		if (here || id === undefined) void this.load();
	}

	/** What the owner does loads at once; an answer still out may be from before it. */
	load() {
		this.#oldest = this.#asked + 1;
		return this.#load();
	}

	/** For the hub's hints, which may come faster than it answers. */
	readonly #reload = oneAtATime(() => this.#load());

	/** For the search box: typing may be faster than the hub answers. */
	readonly #search = oneAtATime(async () => {
		const q = this.#query;
		try {
			const found = await this.#find();
			if (q !== this.#query) return;
			this.#found = found;
			this.#render();
		} catch (e) {
			this.#toasts.error((e as Error).message);
		}
	});

	async #find(): Promise<TicketMatches | undefined> {
		if (!this.#query) return undefined;
		const q = new URLSearchParams({ q: this.#query });
		return this.#api<TicketMatches>("GET", `/search?${q}`);
	}

	async #load() {
		const n = ++this.#asked;
		const m = this.#mode;
		try {
			const id = m.m === "view" || m.m === "edit" ? m.id : undefined;
			/** Nothing when the hub has no such ticket. */
			const loadDetail = async () => {
				const d = await this.#api<TicketDetail>("GET", `/${id}`).catch(
					(e: Error & { status?: number }) => {
						if (e.status !== 404) throw e;
						return undefined;
					},
				);
				// Just opened: its content does not wait for the list (FOX-298). One
				// that shows already is updated together with the list, below.
				if (d && n >= this.#oldest && this.#mode === m && !this.#detail) {
					this.#detail = d;
					this.#render();
				}
				return d;
			};
			const query = this.#query;
			const [{ tickets: list }, detail, matches, f] = await Promise.all([
				this.#api<{ tickets: TicketRow[] }>("GET", ""),
				id === undefined ? undefined : loadDetail(),
				this.#find(),
				m.m === "followups"
					? this.#api<{ followups: FollowupView[] }>("GET", "/followups")
					: undefined,
			]);
			if (n < this.#oldest) return;
			this.#oldest = n;
			this.#list = list;
			if (query === this.#query) this.#found = matches;
			if (f) this.#followups = f.followups;
			this.onList?.(list);
			if (this.#mode === m) {
				this.#missing = detail ? undefined : id;
				if (detail) this.#detail = { ...detail, list };
			}
			this.#toasts.error("");
		} catch (e) {
			if (n < this.#oldest) return;
			this.#toasts.error((e as Error).message);
		}
		this.#render();
	}

	/** The hub says ticket `id` changed. */
	changed(_id: number) {
		void this.#reload();
	}

	/**
	 * The runners' status (online, auto-start, quota, limits) changed. `back`: one
	 * came or went, or the connection is back (hints may have been missed), so
	 * the list is loaded whatever tab shows: the header needs it (FOX-367).
	 */
	runnerChanged(back: boolean) {
		if (back) void this.#reload();
		const r = this.#runner();
		this.#nav.runner = r;
		if (this.#pane.localName === "fox-ticket-detail")
			(this.#pane as FoxTicketDetail).runner = r;
	}

	#runner(): RunnerBoard {
		const c = this.conn;
		return {
			runners: c?.runners ?? [],
			order: c?.order ?? [],
			agentOrder: c?.agentOrder ?? [],
		};
	}

	#go(m: Mode) {
		this.#mode = m;
		this.#detail = undefined;
		this.#missing = undefined;
		this.#toasts.error("");
		this.#toasts.failure("");
		if (m.m === "view" || m.m === "edit") void this.load();
		this.#render();
	}

	/**
	 * Runs one action, then reloads. A second action while one runs is
	 * dropped (a double click), unless `queue`: a manual step's tick is
	 * its own state per box, so quick ticks of two boxes all go through.
	 */
	async #act(f: () => Promise<unknown>, queue = false) {
		if (queue) while (this.#busy) await this.#busy;
		if (this.#busy) return;
		let error = "";
		const run = Promise.resolve()
			.then(f)
			.then(
				() => {},
				(e) => {
					error = (e as Error).message;
				},
			);
		this.#busy = run;
		await run;
		this.#busy = undefined;
		await this.load();
		// load() clears errors; a refused action's reason must stay visible.
		if (error) this.#toasts.error(error);
	}

	/**
	 * Make draft on `fid` (FOX-295). Not an `#act`: several run side by side
	 * and hold up no other action. Pressed again while its planner starts (the
	 * detail was rebuilt meanwhile), it joins the one under way.
	 */
	#makeDraft(id: number, fid: string): Promise<unknown> {
		const key = `${id}:${fid}`;
		const out = this.#drafts.get(key);
		if (out) return out;
		// Not `error`: the reload after another one would take the reason away.
		this.#toasts.failure("");
		return this.#drafts.track(
			key,
			this.#planFollowup(id, fid)
				.catch((e: Error) => this.#toasts.failure(e.message))
				.then(() => this.load()),
		);
	}

	#doFollowup({ ticket: id, action: a }: FollowupActionDetail) {
		if (a.a === "draft") return this.#makeDraft(id, a.followup);
		return this.#act(
			() => this.#api("POST", `/${id}/followups/${a.followup}`, a.body),
			true,
		);
	}

	/** What the detail asked for, on the ticket it showed. */
	#do({ ticket: t, action: a }: TicketActionDetail) {
		switch (a.a) {
			case "move":
				return this.#act(() => this.#move(t, a.to, a.prompt, a.images));
			case "priority":
				return this.#act(() =>
					this.#api("POST", `/${t.id}/priority`, { priority: a.priority }),
				);
			case "booking":
				return this.#act(() =>
					this.#api("POST", `/${t.id}/booking`, { usd: a.usd }),
				);
			case "depends":
				return this.#act(() =>
					this.#api("POST", `/${t.id}/depends`, { dependsOn: a.dependsOn }),
				);
			case "overrule":
				return this.#act(async () => {
					// The note is part of what the owner signs for the next run;
					// the 補充指示 signed with the grant it replaces stays.
					const authorization = await this.conn.authorize(t, {
						notes: { ...overruleNotes(t), [a.decision]: a.note },
						prompt: approvalNote(t),
					});
					await this.#api("POST", `/${t.id}/decisions/${a.decision}`, {
						review: "overruled",
						note: a.note,
						authorization,
					});
				});
			case "start":
				return this.#act(async () => {
					const { sessionId } = await this.conn.request<
						{ sessionId: string },
						"session.create"
					>(
						"session.create",
						{
							cwd: repoCwd(t.repo, this.repos),
							prompt: a.prompt,
							ticket: t.id,
							// Signed in, so no hub can start it on both runners.
							...(a.runner && { runner: a.runner }),
							...(a.agent && { agent: a.agent }),
						},
						a.runner,
					);
					emit(this, "fox-open-session", sessionId);
				});
			case "manualAdd":
				return this.#act(() =>
					this.#api("POST", `/${t.id}/manual`, {
						title: a.title,
						note: a.note,
						when: a.when,
					}),
				);
			case "manualDone":
				return this.#act(
					() =>
						this.#api("POST", `/${t.id}/manual/${a.step}`, { done: a.done }),
					true,
				);
			case "manualDelete":
				return this.#act(() =>
					this.#api("DELETE", `/${t.id}/manual/${a.step}`),
				);
			case "accept":
				return this.#act(() => this.conn.accept(t));
			case "reassign":
				return this.#act(async () => {
					// A new grant naming the runner, keeping what the owner
					// signed for the next run (補充指示, overrule notes).
					const authorization = await this.conn.authorize(t, {
						prompt: approvalNote(t),
						runner: a.runner,
					});
					await this.#api("POST", `/${t.id}/reassign`, { authorization });
				});
		}
	}

	/**
	 * 轉成草稿: a planner on the origin's repo, recorded on the followup
	 * so its item links to it; the page stays on the ticket (FOX-295). The
	 * followup is checked on a fresh copy first; if the hub still will not
	 * tie it (another page took it meanwhile), the runner interrupts and
	 * closes the planner.
	 */
	async #planFollowup(id: number, fid: string) {
		const { ticket: t } = await this.#api<{ ticket: Ticket }>("GET", `/${id}`);
		const f = followupOf(t, fid);
		if (!f) throw new Error(`No follow-up ${fid}`);
		const v = followupViewsOf(t, this.#list).find((x) => x.f.id === fid);
		if (v?.status !== "open" || plannedIn(v))
			throw new Error(`${fid} can no longer be made a draft`);
		await startPlanner(
			this.conn,
			{
				cwd: repoCwd(t.repo, this.repos),
				prompt: followupPrompt(t, f),
				title: `${ticketRef(t.id)} ${f.id}: ${f.title}`,
			},
			"the follow-up",
			(session) =>
				this.#api("POST", `/${t.id}/followups/${fid}/plan`, { session }),
		);
	}

	/** A status move; a move to ready carries a freshly signed authorization. */
	async #move(
		t: Ticket,
		to: TicketStatus,
		prompt?: string,
		images: ImageAttachment[] = [],
	) {
		// The images of an answer are signed as the ticket will name them (FOX-218).
		const signed =
			images.length && t.blocker
				? {
						...t,
						answerImages: withAnswerImages(
							{ ...t, blocker: t.blocker },
							await imagesHash(images),
						),
					}
				: t;
		const authorization =
			to === "ready"
				? await this.conn.authorize(signed, prompt ? { prompt } : {})
				: undefined;
		await this.#api("POST", `/${t.id}/status`, {
			to,
			authorization,
			...(images.length > 0 && { images }),
			// The button says 「標記完成（不 merge）」 for handed-in work.
			...(to === "done" && t.delivery && { unmerged: true }),
		});
	}

	async #save({ id, spec }: { id: number; spec: TicketSpecEdit }) {
		rememberRepo(this.store, spec.repo, this.repos);
		try {
			await this.#api("PUT", `/${id}`, spec);
			this.#go({ m: "view", id });
		} catch (e) {
			this.#toasts.error((e as Error).message);
		}
	}

	async #plan(e: HTMLElementEventMap["fox-ticket-plan"]) {
		try {
			const { sessionId } = await this.conn.request<
				{ sessionId: string },
				"session.create"
			>("session.create", {
				cwd: repoCwd(e.detail.repo, this.repos),
				prompt: e.detail.text,
				planner: true,
				...(e.detail.images.length > 0 && { images: e.detail.images }),
			});
			this.#mode = { m: "list" };
			this.#toasts.error("");
			this.#render();
			emit(this, "fox-open-session", sessionId);
		} catch (err) {
			// The box stays, with what was typed.
			this.#toasts.error((err as Error).message);
		}
	}

	/** Opens a session that triages `repo`'s follow-ups, and shows its chat (FOX-362). */
	async #triage(repo: string) {
		try {
			const { sessionId } = await this.conn.request<
				{ sessionId: string },
				"session.create"
			>("session.create", {
				cwd: repoCwd(repo, this.repos),
				prompt: triagePrompt(repo),
				triage: true,
			});
			emit(this, "fox-open-session", sessionId);
		} catch (err) {
			this.#toasts.error((err as Error).message);
		}
	}

	#render() {
		if (!this.#built) return;
		const m = this.#mode;
		this.#nav.tickets = this.#list;
		this.#nav.found = this.#found;
		this.#nav.active = "id" in m ? m.id : m.m === "followups" ? m.m : undefined;
		this.#nav.runner = this.#runner();
		this.#layout.className = `layout tickets${m.m === "list" ? "" : " has-chat"}`;
		const key =
			m.m === "view" || m.m === "edit"
				? `${this.#missing === m.id ? "missing" : m.m}:${m.id}`
				: m.m;
		if (key !== this.#paneKey) {
			this.#paneKey = key;
			this.#pane = this.#makePane(m);
		}
		const d = this.#detail;
		if (d && (m.m === "view" || m.m === "edit") && d.ticket.id === m.id) {
			if (m.m === "view") (this.#pane as FoxTicketDetail).data = d;
			else (this.#pane as FoxTicketForm).ticket = d.ticket;
		}
		if (m.m === "followups")
			(this.#pane as FoxFollowups).views = this.#followups;
		reconcile(this.#layout, [this.#nav, this.#pane]);
	}

	#makePane(m: Mode): HTMLElement {
		if ((m.m === "view" || m.m === "edit") && this.#missing === m.id)
			return el(
				"section.pane.new.missing",
				{},
				el("h2", {}, `Ticket ${ticketRef(m.id)} not found`),
				el(
					"a.link",
					{ href: routeHash({ tab: "tickets" }) },
					icon("chevron-left"),
					"Back to tickets",
				),
			);
		if (m.m === "view") {
			const d = el("fox-ticket-detail");
			d.repos = this.repos;
			d.keywords = this.keywords;
			d.runner = this.#runner();
			return d;
		}
		if (m.m === "edit") {
			const f = el("fox-ticket-form");
			f.store = this.store;
			f.repos = this.repos;
			return f;
		}
		if (m.m === "new") {
			const n = el("fox-ticket-new");
			n.store = this.store;
			n.repos = this.repos;
			return n;
		}
		if (m.m === "followups") {
			const f = el("fox-followups");
			f.keywords = this.keywords;
			f.repos = this.repos;
			return f;
		}
		return el(
			"section.pane.new",
			{},
			el("h2", {}, "Tickets"),
			el("p.sub", {}, INTRO),
		);
	}
}

customElements.define("fox-tickets", FoxTickets);

declare global {
	interface HTMLElementTagNameMap {
		"fox-tickets": FoxTickets;
	}
}
