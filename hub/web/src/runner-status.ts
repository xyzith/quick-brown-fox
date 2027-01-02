import type {
	AgentView,
	DeviceStatus,
	RunnerId,
	RunnerView,
	TicketRow,
} from "../../../shared/src/index.ts";
import { pendingOn, runningOn } from "../../../shared/src/index.ts";
import { busyUntil, el, reconcile } from "./dom.ts";
import "./quota.ts";

/** A phone: app.css's breakpoint. */
const PHONE = matchMedia("(max-width: 760px)");

/**
 * <fox-runner-status>: the runners' part of the header's status line
 * (FOX-106: every runner alike, by name): 「Den 2/5」 (the tickets it runs
 * and its limit, 「 (1 pending)」 after it when some hold no slot; FOX-367) /
 * 「Lab offline」 for each runner that is not revoked, then one agent's use with its name
 * (FOX-230): the first in the owner's agent order that is online and has
 * any. A runner whose key differs from the one this page pinned gets a
 * warning with 「Trust new key」 (its messages are ignored until then). On a
 * phone (FOX-139) all that folds into one button, a dot per runner and one
 * percentage, which opens and closes it; a warning always shows. `FoxApp`
 * sets `trust` and `status`, and passes each loaded ticket list to
 * `setTickets`; before the first one an online runner says 「online」.
 */
export class FoxRunnerStatus extends HTMLElement {
	trust?: (id: RunnerId) => Promise<void>;
	#status?: DeviceStatus;
	#tickets?: readonly TicketRow[];
	/** The use shown, kept so a re-render does not rebuild it. */
	readonly #quota = el("fox-quota");
	readonly #brief = Object.assign(el("fox-quota"), { brief: true });
	/**
	 * Each runner's warning and its button, kept so a re-render neither loses
	 * a press or the focus (FOX-275) nor draws a busy button idle (FOX-84).
	 */
	readonly #warnings = new Map<
		RunnerId,
		{ box: HTMLElement; trust: HTMLButtonElement }
	>();
	readonly #details = el("div.runner-details", {
		id: "runner-details",
		hidden: true,
	});
	readonly #toggle = Object.assign(
		el("button.small.runners-toggle", {
			"aria-expanded": "false",
			"aria-controls": this.#details.id,
		}),
		{
			onclick: () => {
				this.#details.hidden = !this.#details.hidden;
				this.#toggle.setAttribute(
					"aria-expanded",
					String(!this.#details.hidden),
				);
			},
		},
	);

	constructor() {
		super();
		PHONE.addEventListener("change", () => this.#render());
	}

	set status(s: DeviceStatus | undefined) {
		this.#status = s;
		this.#render();
	}

	setTickets(list: readonly TicketRow[]) {
		this.#tickets = list;
		this.#render();
	}

	#render() {
		const runners = (this.#status?.runners ?? []).filter((r) => !r.revoked);
		const used = this.#used(runners);
		const windows = used?.agent.quota?.windows;
		this.#quota.windows = windows;
		this.#brief.windows = windows;
		const usage = used
			? [
					el("span", {}, `${used.runner.name} ${used.agent.id}`),
					" ",
					this.#quota,
				]
			: [];
		if (PHONE.matches) return this.#renderPhone(runners, usage);
		reconcile(this, [
			...runners.flatMap((r, i) => {
				const warning = this.#warning(r);
				return [i > 0 && " · ", this.#stateOf(r), warning && " ", warning];
			}),
			usage.length > 0 && " · ",
			...usage,
		]);
	}

	#renderPhone(runners: RunnerView[], usage: (Node | string)[]) {
		reconcile(this.#toggle, [
			...runners.map((r) =>
				el(`span.dot.${r.online ? "good" : "bad"}`, {
					role: "img",
					"aria-label": `${r.name} ${r.online ? "online" : "offline"}`,
				}),
			),
			usage.length > 0 && this.#brief,
		]);
		reconcile(this.#details, [
			...runners.map((r) => el("div", {}, this.#stateOf(r))),
			usage.length > 0 && el("div", {}, ...usage),
		]);
		reconcile(this, [
			runners.length > 0 && this.#toggle,
			this.#details,
			...runners.map((r) => this.#warning(r)),
		]);
	}

	#stateOf(r: RunnerView): HTMLElement {
		return el(
			`span.${r.online ? "good" : "bad"}`,
			{ "data-runner": r.id },
			`${r.name} ${r.online ? this.#use(r) : "offline"}`,
		);
	}

	/** 「2/5」, 「1/5 (1 pending)」: an online runner's tickets and its limit. */
	#use(r: RunnerView): string {
		if (!this.#tickets) return "online";
		const pending = pendingOn(this.#tickets, r.id).length;
		return `${runningOn(this.#tickets, r.id).length}/${r.limit}${pending ? ` (${pending} pending)` : ""}`;
	}

	/** The first agent in the owner's order that is online and has a use to show. */
	#used(
		runners: RunnerView[],
	): { runner: RunnerView; agent: AgentView } | undefined {
		for (const ref of this.#status?.agentOrder ?? []) {
			const runner = runners.find((r) => r.id === ref.runner && r.online);
			const agent = runner?.agents.find((a) => a.id === ref.agent);
			if (runner && agent?.quota?.windows) return { runner, agent };
		}
		return undefined;
	}

	/** A key that is not the remembered one: what is wrong, and 「Trust new key」. */
	#warning(r: RunnerView): HTMLElement | undefined {
		if (!this.#status?.mismatch.includes(r.id)) return undefined;
		const kept = this.#warnings.get(r.id) ?? {
			box: el("span.runner-warn"),
			trust: el("button", {}, "Trust new key"),
		};
		this.#warnings.set(r.id, kept);
		const { box, trust } = kept;
		trust.onclick = () => this.#trust(r.id, r.name, trust);
		reconcile(box, [
			el(
				"span.bad",
				{},
				`The key of ${r.name} differs from the one remembered (its messages are hidden)`,
			),
			" ",
			trust,
		]);
		return box;
	}

	#trust(id: RunnerId, name: string, button: HTMLButtonElement) {
		if (
			!confirm(
				`Did ${name} really change its key? (Check the pairing code in its log on the Runners tab first.)`,
			)
		)
			return;
		const work = this.trust?.(id);
		if (work)
			void busyUntil(button, work).catch((e: Error) => alert(e.message));
	}
}

customElements.define("fox-runner-status", FoxRunnerStatus);

declare global {
	interface HTMLElementTagNameMap {
		"fox-runner-status": FoxRunnerStatus;
	}
}
