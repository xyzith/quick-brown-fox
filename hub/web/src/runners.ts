import {
	type AgentRef,
	ALL_CAPS,
	type DeviceConn,
	dateTimeText,
	type Repo,
	type RunnerCaps,
	type RunnerId,
	type RunnerLimits,
	runnersInOrder,
} from "../../../shared/src/index.ts";
import type { AbilityChange, MatrixAgent } from "./ability-matrix.ts";
import "./ability-matrix.ts";
import type { FoxAgentOrder } from "./agent-order.ts";
import "./agent-order.ts";
import { type Api, api, type Fetch } from "./api.ts";
import type { BrowserConn } from "./conn.ts";
import "./devices.ts";
import { answer, BusyKeys, el, setText } from "./dom.ts";
import { formText } from "./form.ts";
import type { PairStart } from "./pair.ts";
import "./pair.ts";
import type { ListedRepo } from "./repos.ts";
import { routeHash } from "./router.ts";
import type { FoxRunnerCard, RunnerCardView } from "./runner-card.ts";
import "./runner-card.ts";
import {
	NotPairedError,
	type RunnerCommand,
	type RunnerErrorDetail,
} from "./runner-command.ts";
import { Sortable } from "./sortable.ts";
import { ToastFeed } from "./toast-feed.ts";

/** As /admin/api/runners returns them (hub/src/relay.ts). */
export interface PendingRunner {
	pub: string;
	code: string;
	/** The name 核准 is prefilled with (its RUNNER_NAME or host name, made unique). */
	name: string;
	since: string;
}
export interface PairedRunner {
	id: RunnerId;
	pub: string;
	code: string;
	name: string;
	approvedAt: string;
	online: boolean;
}

/** A list row and what it was built from; rebuilt only when that changes. */
interface Row {
	key: string;
	li: HTMLElement;
}

/**
 * <fox-runners>: the Runner tab, also shown under the unpaired page (FOX-105).
 * What every agent takes in one `<fox-ability-matrix>` (FOX-224), then one
 * `<fox-runner-card>` per approved runner (FOX-106: any number; its
 * name and 「Rename」, claude login, limit, auto-start, pairing with this
 * browser, 撤銷), in the runner order (FOX-165: a card is dragged by its
 * grip, mouse or touch, or moved with ↑ / ↓ while focused; the new order
 * is saved to the hub's /order), and 「Add runner」: how to set up a
 * runner on a new machine, then the runners waiting for approval (compare
 * the code with the runner's log, give it a name, 核准; the name starts as
 * the one it suggests, made unique). The panel opens
 * by itself while a runner waits. Reads /admin/api/runners; the page calls
 * `changed()` on the hub's {t:"runners"} hint, `statusChanged()` on the
 * runner frame, and sets `conn` and `pair` (the connection's pairing call).
 *
 * Rows and cards are keyed and updated in place: a reload never detaches
 * what is being typed in, so its text and focus survive the hint.
 */
export class FoxRunners extends HTMLElement {
	/** Defaults to the page's fetch; tests point it at their own hub. */
	set fetch(f: Fetch | undefined) {
		this.#api = api("/admin/api/runners", { fetch: f });
	}
	#api: Api = api("/admin/api/runners");
	/** Pairs this browser with that runner (FoxApp passes the connection's). */
	pair?: (
		name: string,
		runner: RunnerId,
		signal?: AbortSignal,
	) => Promise<PairStart>;
	/** The page's connection: runner status, and commands to a runner. */
	#conn?: DeviceConn;
	set conn(c: BrowserConn) {
		this.#conn = c;
		this.devices.conn = c;
		this.statusChanged();
	}
	readonly devices = el("fox-devices");
	readonly #columns = el("div.tab-cols");
	readonly #pairCard = el("fox-pair");
	readonly #pairCancel = el("button", {}, "Cancel");
	/** In the page only while open. */
	readonly #pairDialog = el(
		"dialog.pair-dialog",
		{},
		this.#pairCard,
		this.#pairCancel,
	);
	#pending: PendingRunner[] = [];
	#paired: PairedRunner[] = [];
	/** Errors and form problems (FOX-86); a reload clears the error, not a form's. */
	readonly #toasts = new ToastFeed(this);
	#busy = false;
	/** 核准 / 撤銷 out, by `approve:` / `revoke:` + key (FOX-84): rows rebuilt meanwhile show them busy. */
	readonly #out = new BusyKeys();
	/** Only the newest load's answer is shown. */
	#loads = 0;
	#newest = Promise.resolve();
	/** The name typed per pending key, kept across reloads. */
	readonly #draft = new Map<string, { name: string }>();
	readonly #pendingRows = new Map<string, Row>();
	// The skeleton, built once on first connect.
	#built = false;
	readonly #pendingList = el("ul.runner-list");
	readonly #pendingNone = el("p.sub", {}, "No runners waiting for approval");
	readonly #cardList = el("div.runner-cards");
	readonly #pairedNone = el("p.sub", {}, "No paired runners yet");
	readonly #cards = new Map<RunnerId, FoxRunnerCard>();
	/** The owner's runner order, as the hub last said or as just moved here. */
	#order: RunnerId[] = [];
	readonly #sort = new Sortable<FoxRunnerCard>({
		list: this.#cardList,
		row: "fox-runner-card",
		focus: "article.runner-card",
		moved: (cards) => this.#reordered(cards.map((c) => c.runner)),
		redraw: () => this.#renderCards(),
	});
	/** The owner's order of every runner's agents (FOX-178). */
	#agentOrder: readonly Required<AgentRef>[] = [];
	readonly #agentList: FoxAgentOrder = el("fox-agent-order");
	readonly #agentsNone = el("p.sub", {}, "No agents yet");
	#limits?: RunnerLimits;
	#testLimits?: RunnerLimits;
	#caps?: Record<RunnerId, RunnerCaps>;
	/** Every runner's agents, online or not, for the matrix (FOX-224). */
	#agents: Record<RunnerId, readonly MatrixAgent[]> = {};
	/** The repos switched to the cloud; whether it can be used now is the Tests tab's to say. */
	readonly #cloudRepos = el("span");
	readonly #cloudNote = el(
		"p.sub",
		{ hidden: true },
		"E2e of these repos goes to the Claude cloud, not by the E2E tests set here, while an online runner can send it: ",
		this.#cloudRepos,
		". Where it runs now: ",
		el("a", { href: routeHash({ tab: "daily" }) }, "Tests"),
		".",
	);
	readonly #matrix = el("fox-ability-matrix");
	/** The repos each runner does not handle (FOX-149). */
	#repoOff: Record<RunnerId, readonly string[]> = {};
	#repos: readonly Repo[] = [];
	readonly #addButton = el("button.add-runner", {}, "Add runner");
	readonly #addPanel = el("div.add-runner-panel", { hidden: true });
	/** Pending runners the panel was last opened for by itself. */
	#autoOpened = "";

	constructor() {
		super();
		// FOX-303: one request for all of it. Settles after the reload, so the
		// card's boxes are compared with what the hub has now.
		this.addEventListener("fox-runner-settings", (e) => {
			const { runner, settings } = e.detail;
			answer(
				e,
				this.#api(
					"PUT",
					`/${encodeURIComponent(runner)}/settings`,
					settings,
				).finally(() => this.load()),
			);
		});
		this.addEventListener("fox-abilities", (e) =>
			answer(e, this.#saveAbilities(e.detail)),
		);
		// Resolves true once renamed (the card closes its form), false if refused.
		this.addEventListener("fox-runner-rename", (e) => {
			const { runner, name } = e.detail;
			const put = this.#api("PUT", `/${encodeURIComponent(runner)}/name`, {
				name,
			});
			void put.then(
				() => this.load(),
				(err: Error) => this.#toasts.error(err.message),
			);
			answer(
				e,
				put.then(
					() => true,
					() => false,
				),
			);
		});
		this.addEventListener("fox-runner-revoke", (e) =>
			answer(
				e,
				this.#act(() =>
					this.#api("DELETE", `/${encodeURIComponent(e.detail)}`),
				),
			),
		);
		this.addEventListener("fox-runner-pair", (e) => this.#showPair(e.detail));
		this.#pairCancel.onclick = () => this.#pairDialog.close();
		this.#pairCard.addEventListener("fox-paired", () => {
			this.#pairDialog.close();
			void this.devices.refresh();
		});
		this.#pairDialog.addEventListener("close", () => {
			this.#pairCard.cancel();
			this.#pairDialog.remove();
		});
		// A card's command to its runner (login, auto-start) failed, or one worked.
		this.addEventListener("fox-runner-error", (e) =>
			this.#commandError(e.detail),
		);
	}

	/** The toast says why; not paired with that runner: with a button to pair (FOX-344). */
	#commandError({ text, pair }: RunnerErrorDetail) {
		this.#toasts.error(
			text,
			pair
				? {
						label: "Pair with this browser",
						run: () => {
							this.#toasts.error("");
							this.#showPair(pair);
						},
					}
				: undefined,
		);
	}

	/** Sends a runner a signed command; one that does not know this browser is a `NotPairedError`. */
	async #command(
		id: RunnerId,
		...[type, body, timeoutMs]: Parameters<RunnerCommand>
	) {
		if (!this.#conn) throw new Error("Not connected");
		try {
			return await this.#conn.request(type, body, id, timeoutMs);
		} catch (e) {
			if ((e as Error).message === "unknown-key")
				throw new NotPairedError(id, this.#conn.nameOf(id));
			throw e;
		}
	}

	/**
	 * The matrix's changes (FOX-224), one request per agent and one per
	 * runner. Settles after the reload, never rejecting: the matrix then
	 * has the hub's values, so a header's next click goes by them.
	 */
	async #saveAbilities(changes: AbilityChange[]) {
		const puts = Map.groupBy(changes, ({ runner, agent }) =>
			agent === undefined
				? `/${encodeURIComponent(runner)}/caps`
				: `/${encodeURIComponent(runner)}/agents/${encodeURIComponent(agent)}`,
		);
		const done = await Promise.allSettled(
			[...puts].map(([path, cs]) => {
				const on = Object.fromEntries(cs.map((c) => [c.name, c.on]));
				return this.#api(
					"PUT",
					path,
					cs[0].agent === undefined ? { caps: on } : on,
				);
			}),
		);
		await this.load();
		const refused = done.find((d) => d.status === "rejected");
		if (refused) this.#toasts.error((refused.reason as Error).message);
	}

	disconnectedCallback() {
		this.#pairDialog.close();
	}

	connectedCallback() {
		this.#build();
		const unpaired = this.previousElementSibling?.localName === "fox-pair";
		// Moving it reconnects it, which refreshes it once more.
		if (unpaired) {
			if (this.firstElementChild !== this.devices) this.prepend(this.devices);
		} else if (this.#columns.nextElementSibling !== this.devices)
			this.#columns.after(this.devices);
	}

	#build() {
		if (this.#built) return;
		this.#built = true;
		this.classList.add("pane", "new", "runners");
		this.#addButton.onclick = () => {
			this.#addPanel.hidden = !this.#addPanel.hidden;
		};
		this.#addPanel.append(
			el("h3", {}, "Add a runner"),
			el(
				"ol.install-steps",
				{},
				el(
					"li",
					{},
					"On the new machine, clone the Quick Brown Fox repo with its fox-sync remote and run npm ci.",
				),
				el(
					"li",
					{},
					"Write ~/.config/fox-runner/env (0600): HUB_URL, CF_ACCESS_CLIENT_ID, CF_ACCESS_CLIENT_SECRET, and optionally RUNNER_NAME (the name suggested below; default the host name).",
				),
				el(
					"li",
					{},
					"Install and start the fox-runner user unit (the steps are in runner/deploy/fox-runner.service), or run runner/bin/fox-runner serve.",
				),
				el(
					"li",
					{},
					'It shows below with a pairing code. Check that code against the runner\'s log (it prints "pairing code" on start), give it a name (unique among the runners), and approve it. Then log in to Claude from its card.',
				),
			),
			el("h3", {}, "Waiting for approval"),
			this.#pendingList,
			this.#pendingNone,
		);
		this.replaceChildren(
			el("h2", {}, "Runners"),
			el(
				"p.sub",
				{},
				"The table sets what each agent takes; click a column or an agent to turn all of it on or off. Each runner has a card below with its agents' logins and quota, and the rest of its settings under Details. A runner that connects to the hub must be approved under Add runner first. Revoked, it disconnects at once and comes back there when it reconnects; its tickets keep its name and can be reassigned.",
			),
			el("div.wt-row", {}, this.#addButton),
			this.#addPanel,
			this.#cloudNote,
			this.#matrix,
			this.#columns,
			this.#toasts.toast,
		);
		this.#columns.append(
			el(
				"div.tab-col",
				{},
				el(
					"p.sub",
					{},
					"Drag a card by its grip (or focus it and press the up / down arrow) to reorder: new chats go to the first online runner that takes them.",
				),
				this.#cardList,
				this.#pairedNone,
			),
			el(
				"div.tab-col",
				{},
				el("h3", {}, "Ticket order"),
				el(
					"p.sub",
					{},
					"A new ticket goes to the first agent here that can take it: one that is paused, out of quota or on a full runner is passed over. A started ticket stays with its agent. Drag to reorder, or focus a row and press the up / down arrow.",
				),
				this.#agentList,
				this.#agentsNone,
			),
		);
		// The toast goes into an open details dialog, or the modal's backdrop
		// would cover it (and make its dismiss button inert).
		this.#cardList.addEventListener(
			"toggle",
			(e) => {
				const d = e.target;
				if (!(d instanceof HTMLDialogElement)) return;
				if ((e as ToggleEvent).newState === "open")
					d.append(this.#toasts.toast);
				else if (d.contains(this.#toasts.toast))
					this.append(this.#toasts.toast);
			},
			true,
		);
		this.#agentList.addEventListener("fox-agent-order", (e) => {
			const order = (e as CustomEvent<Required<AgentRef>[]>).detail;
			this.#agentOrder = order;
			void this.#saveAgentOrder();
		});
		this.#render();
	}

	/** Settles once the list shows what the hub has, by a newer load if any. */
	load(): Promise<void> {
		this.#newest = this.#load();
		return this.#newest;
	}

	async #load() {
		const n = ++this.#loads;
		let r:
			| {
					pending: PendingRunner[];
					paired: PairedRunner[];
					order?: RunnerId[];
					agentOrder?: Required<AgentRef>[];
					limits?: RunnerLimits;
					testLimits?: RunnerLimits;
					caps?: Record<RunnerId, RunnerCaps>;
					agents?: Record<RunnerId, MatrixAgent[]>;
					repoOff?: Record<RunnerId, string[]>;
			  }
			| undefined;
		let error = "";
		try {
			r = await this.#api("GET");
		} catch (e) {
			error = (e as Error).message;
		}
		if (n !== this.#loads) return this.#newest;
		if (r) {
			this.#pending = r.pending;
			this.#paired = r.paired;
			if (r.order) this.#order = r.order;
			if (r.agentOrder && !this.#savingAgents) this.#agentOrder = r.agentOrder;
			if (r.limits) this.#limits = r.limits;
			if (r.testLimits) this.#testLimits = r.testLimits;
			if (r.caps) this.#caps = r.caps;
			if (r.agents) this.#agents = r.agents;
			if (r.repoOff) this.#repoOff = r.repoOff;
		}
		this.#toasts.error(error);
		this.#render();
	}

	/** The hub says the list changed. */
	changed() {
		void this.load();
	}

	/** The hub's repo list (FOX-149: a checkbox per repo on each card). */
	set repos(r: readonly ListedRepo[]) {
		this.#repos = r;
		const cloud = r.filter((x) => x.cloud).map((x) => x.name);
		this.#cloudNote.hidden = cloud.length === 0;
		setText(this.#cloudRepos, cloud.join(", "));
		this.#renderCards();
	}
	get repos(): readonly Repo[] {
		return this.#repos;
	}

	get pending(): readonly PendingRunner[] {
		return this.#pending;
	}
	get paired(): readonly PairedRunner[] {
		return this.#paired;
	}

	/** The runner frame changed (online, auto-start, claude, limits, caps). */
	statusChanged() {
		this.devices.statusChanged();
		const c = this.#conn;
		if (c?.runners.length) {
			if (!this.#savingAgents) this.#agentOrder = c.agentOrder;
			this.#limits = c.limits;
			this.#caps = Object.fromEntries(c.runners.map((r) => [r.id, r.caps]));
			this.#agents = Object.fromEntries(c.runners.map((r) => [r.id, r.agents]));
			this.#repoOff = Object.fromEntries(
				c.runners.map((r) => [r.id, r.repoOff ?? []]),
			);
		}
		this.#renderCards();
	}

	#render() {
		if (!this.#built) return;
		this.#sync(
			this.#pendingList,
			this.#pendingNone,
			this.#pendingRows,
			this.#pending.map((p) => ({
				id: p.pub,
				key: JSON.stringify([p.code, p.name, p.since]),
				make: () => this.#pendingRow(p),
			})),
		);
		// A runner waiting: open the panel once for it (closing it stays closed).
		const waiting = this.#pending.map((p) => p.pub).join();
		if (waiting && waiting !== this.#autoOpened) this.#addPanel.hidden = false;
		this.#autoOpened = waiting;
		this.#renderCards();
	}

	/** One card per approved runner, in the owner's order (then the rest). */
	#renderCards() {
		if (!this.#built) return;
		const paired = runnersInOrder(this.#paired, this.#order);
		const cards = paired.map((rec) => {
			const id = rec.id;
			let card = this.#cards.get(id);
			if (!card) {
				card = el("fox-runner-card");
				card.command = (...cmd) => this.#command(id, ...cmd);
				this.#cards.set(id, card);
			}
			card.record = rec;
			card.pairable = Boolean(this.pair);
			card.view = this.#cardView(id);
			return card;
		});
		const ids = paired.map((p) => p.id);
		for (const [id, card] of this.#cards)
			if (!ids.includes(id)) {
				// Its open dialog (a Revoke from it) may hold the toast.
				if (card.contains(this.#toasts.toast)) this.append(this.#toasts.toast);
				card.remove();
				this.#cards.delete(id);
			}
		this.#pairedNone.hidden = cards.length > 0;
		this.#matrix.runners = paired.map(({ id, name }) => ({
			id,
			name,
			agents: this.#agents[id] ?? [],
			caps: this.#caps?.[id] ?? ALL_CAPS,
		}));
		// A focused or open card is never moved (that would blur it or close
		// its dialog).
		this.#sort.place(
			cards,
			cards.find((c) => c.contains(document.activeElement) || c.detailsOpen),
		);
		this.#renderAgents();
	}

	#renderAgents() {
		this.#agentsNone.hidden = this.#agentOrder.length > 0;
		this.#agentList.agents = this.#agentOrder.map((a) => {
			const v = this.#conn?.runner(a.runner);
			return {
				...a,
				name:
					this.#paired.find((p) => p.id === a.runner)?.name ??
					v?.name ??
					a.runner,
				email: v?.agents.find((x) => x.id === a.agent)?.claude.email,
			};
		});
	}

	/** A new order from this page: shown at once, saved in the hub. */
	#reordered(order: RunnerId[]) {
		if (
			order.join() ===
			runnersInOrder(this.#paired, this.#order)
				.map((p) => p.id)
				.join()
		)
			return;
		this.#order = order;
		this.#api("PUT", "/order", { order }).then(
			() => this.load(),
			async (err: Error) => {
				await this.load();
				this.#toasts.error(err.message);
			},
		);
	}

	/** An agent order is being saved: what the hub says meanwhile is older. */
	#savingAgents = false;

	/** Saves the agent order, one request at a time, until the hub has the last one. */
	async #saveAgentOrder() {
		if (this.#savingAgents) return;
		this.#savingAgents = true;
		let error = "";
		let order: readonly Required<AgentRef>[];
		do {
			order = this.#agentOrder;
			try {
				await this.#api("PUT", "/agent-order", { order });
				error = "";
			} catch (e) {
				error = (e as Error).message;
			}
		} while (order !== this.#agentOrder);
		this.#savingAgents = false;
		await this.load();
		if (error) this.#toasts.error(error);
	}

	/** What a runner's card shows from the runner frame. */
	#cardView(id: RunnerId): RunnerCardView {
		const c = this.#conn;
		const r = c?.runner(id);
		const online = r?.online === true;
		const limit = this.#limits?.[id];
		const testLimit = this.#testLimits?.[id];
		const off = this.#repoOff[id] ?? [];
		return {
			online,
			...(online && r?.autoStart !== undefined && { autoStart: r.autoStart }),
			...(online && r?.shutdown && { shutdown: r.shutdown }),
			...(online && r?.update && { update: r.update }),
			agents: r?.agents ?? [],
			...(online && r?.install && { install: r.install }),
			...(r?.claudeVersion && { claudeVersion: r.claudeVersion }),
			...(limit !== undefined && { limit }),
			...(testLimit !== undefined && { testLimit }),
			// Only an online runner's (the hub sends no other).
			...(r?.retentionDays !== undefined && {
				retentionDays: r.retentionDays,
			}),
			repos: this.#repos.map(({ name }) => ({ name, on: !off.includes(name) })),
			commands: Boolean(c?.usable(id)),
		};
	}

	/**
	 * Makes `list` hold these rows in this order, touching only what changed:
	 * a row whose key is the same stays where it is (never removed and put
	 * back, which would blur a focused input inside it).
	 */
	#sync(
		list: HTMLElement,
		none: HTMLElement,
		rows: Map<string, Row>,
		want: { id: string; key: string; make: () => HTMLElement }[],
	) {
		const nodes = want.map((w) => {
			const had = rows.get(w.id);
			if (had?.key === w.key) return had.li;
			const li = w.make();
			if (had) had.li.replaceWith(li);
			rows.set(w.id, { key: w.key, li });
			return li;
		});
		const ids = new Set(want.map((w) => w.id));
		for (const [id, row] of rows)
			if (!ids.has(id)) {
				row.li.remove();
				rows.delete(id);
			}
		nodes.forEach((li, i) => {
			if (list.children[i] !== li)
				list.insertBefore(li, list.children[i] ?? null);
		});
		list.hidden = !nodes.length;
		none.hidden = !!nodes.length;
	}

	#pendingRow(p: PendingRunner): HTMLElement {
		const d = this.#draft.get(p.pub) ?? { name: p.name };
		this.#draft.set(p.pub, d);
		const name = el("input", {
			name: "name",
			value: d.name,
			maxlength: "64",
			required: true,
		});
		name.oninput = () => {
			d.name = name.value;
		};
		const form = el(
			"fox-form",
			{},
			el(
				"div.wt-row",
				{},
				el("fox-field", { label: "Name " }, name),
				this.#out.mark(
					`approve:${p.pub}`,
					el("button.primary", { type: "submit" }, "Approve"),
				),
			),
		);
		form.submit = (data) =>
			this.#out.track(
				`approve:${p.pub}`,
				this.#act(() =>
					this.#api("POST", `/${encodeURIComponent(p.pub)}/approve`, {
						name: formText(data, "name").trim(),
					}).then(() => this.#draft.delete(p.pub)),
				),
			);
		return el(
			"li.runner.pending",
			{ "data-pub": p.pub },
			el("div.runner-code", {}, p.code),
			el("span.sub", {}, `${p.name} · connected ${dateTimeText(p.since)}`),
			form,
		);
	}

	/** 「與這個瀏覽器配對」: the pairing card for that runner, in a modal dialog in place of its Details. */
	#showPair(id: RunnerId) {
		const pair = this.pair;
		if (!pair) return;
		this.#cards.get(id)?.closeDetails();
		const card = this.#pairCard;
		card.runner = id;
		card.runnerName = this.#conn?.nameOf(id) ?? id;
		card.online = true;
		card.pair = (name, signal) => pair(name, id, signal);
		this.append(this.#pairDialog);
		this.#pairDialog.showModal();
	}

	async #act(f: () => Promise<unknown>) {
		if (this.#busy) return;
		this.#busy = true;
		let error = "";
		try {
			await f();
		} catch (e) {
			error = (e as Error).message;
		} finally {
			this.#busy = false;
		}
		await this.load();
		if (error) this.#toasts.error(error);
	}
}

customElements.define("fox-runners", FoxRunners);

declare global {
	interface HTMLElementTagNameMap {
		"fox-runners": FoxRunners;
	}
}
