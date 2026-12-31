import { APP_NAME } from "../../../shared/src/index.ts";
import { AccessSession } from "./access-session.ts";
import { BrowserConn } from "./conn.ts";
import { el, icon, reconcile, stylesheet } from "./dom.ts";
import {
	loadOrCreateDeviceKey,
	loadPins,
	savePaired,
	savePins,
} from "./keystore.ts";
import "./chat.ts";
import "./concepts-tab.ts";
import "./daily.ts";
import { logoButton } from "./logo-button.ts";
import "./login-expired.ts";
import "./mascot.ts";
import "./pair.ts";
import "./repos-tab.ts";
import "./runner-status.ts";
import { fetchRepos, LS, reloadRepos } from "./repos.ts";
import { navigate, type Route, readRoute, routeHash } from "./router.ts";
import type { FoxRunners } from "./runners.ts";
import "./runners.ts";
import { TAB_NAMES, type Tab, tabButton } from "./tab-button.ts";
import { themeButton } from "./theme-button.ts";
import "./tickets.ts";
import "./usage.ts";

document.head.append(stylesheet("listbox.css")); // the page's <fox-listbox>es (FOX-92)

type View = "loading" | "unpaired" | "ready";
type PairFn = NonNullable<FoxRunners["pair"]>;

/**
 * <fox-app>: the page shell. Holds the connection (BrowserConn), the tab bar
 * and the status line; the tabs are their own elements (<fox-chat>, the
 * <fox-tickets>, <fox-runners>), and the unpaired page is <fox-pair>.
 * The hash says which tab and what in it (router.ts); the page hands it down
 * on load and on every `hashchange`, and the tabs write it back.
 */
class FoxApp extends HTMLElement {
	#conn!: BrowserConn;
	#view: View = "loading";
	/** Which runners were usable (ids), to reload the list when that changes. */
	#wasOnline = "";
	#error = "";
	// Stable nodes, re-filled on render.
	#status = el("div.status");
	#access = new AccessSession();
	#expired = el("fox-login-expired");
	#refresh = el("button.icon", { "aria-label": "Refresh" }, icon("refresh-cw"));
	#runnerStatus = Object.assign(el("fox-runner-status"), {
		trust: (id: string) => this.#conn.trust(id),
	});
	#route: Route = readRoute();
	/** Each tab's last hash, so a tab button goes back to where it was. */
	#last = new Map<Tab, string>();
	#runners = el("fox-runners");
	#pair = el("fox-pair");
	#chat = el("fox-chat");
	#tabs = el("nav.tabs");
	#tickets = el("fox-tickets");
	#main = el("main");
	#mascot = el("fox-mascot");
	/** The element that is a tab's pane. */
	#panes = {
		chat: this.#chat,
		tickets: this.#tickets,
		runners: this.#runners,
		daily: el("fox-daily"),
		usage: el("fox-usage"),
		repos: el("fox-repos"),
		concepts: el("fox-concepts"),
	};

	constructor() {
		super();
		// The first pairing (any runner, FOX-106) shows the tabs.
		this.addEventListener("fox-paired", () => {
			if (this.#view !== "ready") this.#paired();
		});
		// On #chat itself: it is detached while another tab shows.
		this.#chat.addEventListener("fox-unread", (e) => {
			document.title = e.detail ? `(${e.detail}) ${APP_NAME}` : APP_NAME;
		});
		this.addEventListener("fox-open-session", (e) => {
			if (navigate(routeHash({ tab: "chat", session: e.detail }))) return;
			this.#chat.open(e.detail);
			void this.#chat.refresh();
		});
		window.addEventListener("hashchange", () => {
			this.#route = readRoute();
			this.#applyRoute();
		});
	}

	get #tab(): Tab {
		return this.#route.tab;
	}

	connectedCallback() {
		this.#refresh.onclick = () => location.reload();
		const logo = logoButton(this.#mascot);
		this.replaceChildren(
			el("header", {}, logo, this.#tabs, this.#status, themeButton()),
			this.#main,
			this.#mascot,
		);
		void this.#boot();
	}

	async #boot() {
		// The repo pickers need the hub's list before any view draws one.
		const repos = fetchRepos().catch(() => []);
		try {
			const key = await loadOrCreateDeviceKey();
			const { pins, paired } = await loadPins();
			this.#conn = new BrowserConn(key, pins, {
				onPins: (p) => void savePins(p),
			});
			this.#chat.conn = this.#panes.concepts.conn = this.#conn;
			Object.assign(this.#panes.daily, { key, conn: this.#conn });
			Object.assign(this.#panes.repos, { key, conn: this.#conn });
			this.#chat.store = LS;
			this.#tickets.conn = this.#runners.conn = this.#conn;
			this.#tickets.store = LS;
			// The Runner tab pairs any runner (FOX-59); keys are kept by onPins.
			this.#runners.pair = async (name, runner, signal) => {
				const { code, done } = await this.#conn.pair(name, runner, signal);
				const save = (pub: string) => savePaired().then(() => pub);
				return { code, done: done.then(save) };
			};
			this.#pair.pair = async (name) => {
				const p = await (this.#runners.pair as PairFn)(name, this.#pair.runner);
				// While the code shows, the card stands alone (as before #25);
				// a failed pairing brings the runner list back with the form.
				this.#runners.remove();
				const done = p.done.catch((e) => {
					this.#renderPair();
					throw e;
				});
				return { code: p.code, done };
			};
			this.#mascot.watch(this.#conn, this.#chat);
			this.#conn.onStatus(() => this.#onStatus());
			this.#conn.on((m, from) => {
				if (this.#view === "ready") this.#chat.runnerMsg(m, from);
			});
			this.#conn.onTicket((id) => {
				this.#tickets.changed(id);
				this.#chat.ticketsChanged();
			});
			this.#conn.onRunners(() => {
				this.#runners.changed();
				this.#panes.repos.runnersChanged();
			});
			// The hub's repo list changed (FOX-128): pickers drawn from now on, and the tab.
			this.#conn.onRepos(() => {
				void reloadRepos([
					this.#chat,
					this.#tickets,
					this.#panes.concepts,
					this.#panes.daily,
					this.#runners,
				]);
				void this.#panes.repos.load();
				this.#panes.daily.statusChanged();
			});
			this.#conn.onFailures = () => {
				if (!this.#access.expired) void this.#access.recheck(); // Access may refuse the upgrade
				this.#renderStatus();
			};
			this.#access.onChange = () => this.#renderStatus();
			this.#access.watch(this.#conn);
			this.#chat.repos = this.#tickets.repos = await repos;
			this.#panes.concepts.repos = this.#runners.repos = this.#chat.repos;
			this.#panes.daily.repos = this.#chat.repos;
			this.#view = paired ? "ready" : "unpaired";
			this.#conn.start();
			void this.#runners.load();
			this.#applyRoute();
		} catch (e) {
			this.#error = `Cannot set up the device key: ${(e as Error).message}`;
		}
		this.#render();
	}

	/** Runner on/offline: the status line, the tabs and the pair card. */
	#onStatus() {
		// Back online (also our own reconnect: its first frame is the runner
		// status) or a runner came or went: reload the merged list.
		const c = this.#conn;
		const online = c.runners
			.filter((r) => c.usable(r.id))
			.map((r) => r.id)
			.join();
		if (online && online !== this.#wasOnline && this.#view === "ready")
			void this.#chat.refresh();
		this.#wasOnline = online;
		this.#chat.statusChanged();
		this.#renderStatus();
		this.#tickets.runnerChanged();
		this.#runners.statusChanged();
		this.#panes.daily.statusChanged();
		this.#panes.repos.runnersChanged();
		this.#pair.statusChanged(this.#conn);
	}

	/** Hand the route to its tab (only once paired: a session is not opened before). */
	#applyRoute() {
		const r = this.#route;
		// The Concepts button always means its list.
		if (r.tab !== "concepts") this.#last.set(r.tab, routeHash(r));
		if (this.#view === "ready") {
			if (r.tab === "chat") {
				this.#chat.show(r.session, r.compose);
				// Offline: #onStatus refreshes once a runner is back.
				if (this.#conn.anyOnline) void this.#chat.refresh();
			} else if (r.tab === "tickets") this.#tickets.show(r.ticket);
			else if (r.tab === "repos") this.#panes.repos.show(r.repo);
			else if (r.tab === "concepts") this.#panes.concepts.show(r.concept);
			else void this.#panes[r.tab].load();
		}
		this.#renderReady();
	}

	/** A tab button: back to where that tab was; the open tab reloads in place. */
	#tabClick(tab: Tab) {
		if (navigate(this.#last.get(tab) ?? routeHash({ tab } as Route))) return;
		if (tab === "chat") void this.#chat.refresh();
		else void this.#panes[tab].load();
	}

	#renderTabs() {
		const ready = this.#view === "ready";
		this.#tabs.replaceChildren(
			...(ready ? TAB_NAMES : []).map((t) =>
				tabButton(t, this.#tab === t, () => this.#tabClick(t)),
			),
		);
		this.#tabs.hidden = !ready;
	}

	#renderStatus() {
		const c = this.#conn;
		const s = c?.status;
		const parts: (string | Node)[] = [];
		if (this.#access.expired) parts.push(this.#expired);
		else if (!c) parts.push("…");
		else if (c.failures >= 3)
			parts.push(
				el("span.bad", {}, "Cannot reach the hub (login expired?)"),
				" ",
				this.#refresh,
			);
		else if (!s?.runners.some((r) => !r.revoked))
			parts.push(el("span.bad", {}, "No runner"));
		this.#runnerStatus.status = s;
		parts.push(this.#runnerStatus);
		reconcile(this.#status, parts); // in place: a focused button stays focused
	}

	#render() {
		this.#renderStatus();
		if (this.#error && this.#view === "loading") {
			this.#main.replaceChildren(el("p.bad", {}, this.#error));
			return;
		}
		if (this.#view === "loading")
			this.#main.replaceChildren(el("p", {}, "Loading…"));
		else if (this.#view === "unpaired") this.#renderPair();
		else this.#renderReady();
	}

	/** The open tab's element; only put in when not there (re-inserting would blur a field). */
	#renderReady() {
		this.#renderTabs();
		if (this.#view !== "ready") return;
		const pane = this.#panes[this.#tab];
		if (this.#main.firstChild !== pane || this.#main.childNodes.length !== 1)
			this.#main.replaceChildren(pane);
	}

	/** The pair card, with the runner list under it (a runner waiting for approval cannot pair a device yet). */
	#renderPair() {
		this.#pair.statusChanged(this.#conn);
		// Only when not there yet: re-inserting would blur a field being typed in.
		if (
			this.#main.firstElementChild !== this.#pair ||
			this.#pair.nextElementSibling !== this.#runners
		)
			this.#main.replaceChildren(this.#pair, this.#runners);
	}

	/** <fox-pair> saw its runner confirm; the key is saved. */
	#paired() {
		this.#error = "";
		this.#view = "ready";
		this.#render();
		this.#applyRoute();
	}
}

customElements.define("fox-app", FoxApp);
