import {
	AGENT_LABEL_MAX,
	type AgentView,
	type RunnerId,
	STOP_THRESHOLD_MAX,
	STOP_THRESHOLD_MIN,
	type StopThresholds,
	TICKET_QUOTA_SHARE,
	USD_MAX,
	usdText,
} from "../../../shared/src/index.ts";
import type { AgentCardView } from "./agent-card.ts";
import "./confirm.ts";
import { answer, el, request, setText, showText } from "./dom.ts";
import { formText } from "./form.ts";
import { type RunnerCommand, runCommand } from "./runner-command.ts";

/** detail of `fox-agent-thresholds`: where this agent's account stops new tickets (FOX-197). */
export interface AgentThresholdsDetail {
	runner: RunnerId;
	agent: string;
	thresholds: StopThresholds;
}

/** detail of `fox-agent-total`: what this agent's account's 5-hour window is worth, null = as measured (FOX-196). */
export interface AgentTotalDetail {
	runner: RunnerId;
	agent: string;
	total: number | null;
}

/** The threshold boxes, in the order they show. */
const THRESHOLDS: [keyof StopThresholds, string][] = [
	["five_hour", "Stop at 5-hour usage (%)"],
	["seven_day", "Stop at 7-day usage (%)"],
];

/** What the account's 5-hour window is worth and where that comes from. */
function totalText(total: AgentView["total"]): string {
	if (!total)
		return `5-hour total: not measured yet, each ticket counts ${Math.round(TICKET_QUOTA_SHARE * 100)}%`;
	return total.manual
		? `5-hour total: ${usdText(total.usd)} (manual)`
		: `5-hour total: about ${usdText(total.usd)} (automatic, from recent use)`;
}

/**
 * <fox-agent-details>: one agent's settings in its runner's details dialog
 * (FOX-224), a `section.agent-details`: the use at which its account stops
 * new tickets (FOX-197) and its 5-hour total (FOX-196), both shared by every
 * agent of the account and not shown while no account is known, and Delete
 * (a two-step confirm; the runner or hub may refuse it, the toast says
 * why). A Grok account has only a weekly use (FOX-230): its agent shows the
 * 7-day threshold alone and no total, and has an account label box.
 *
 * `<fox-runner-card>` sets `view` and `command`; the section fires
 * `fox-agent-thresholds` and `fox-agent-total` with `request` and
 * `fox-runner-error` for a command's error ("" once one works). Built once
 * and updated in place: the boxes keep what is typed.
 */
export class FoxAgentDetails extends HTMLElement {
	#view?: AgentCardView;
	command?: RunnerCommand;
	#built = false;
	readonly #section = el("section.agent-details");
	readonly #title = el("strong");
	readonly #labelForm = el("fox-form");
	readonly #labelBox = el("input", {
		name: "label",
		maxlength: String(AGENT_LABEL_MAX),
		autocomplete: "off",
		placeholder: "none",
	});
	/** As the thresholds' `shown`. */
	#labelShown = "";
	readonly #thresholdForm = el("fox-form");
	readonly #thresholds = THRESHOLDS.map(([key, label]) => {
		const box = el("input", {
			type: "number",
			name: key,
			required: true,
			min: String(STOP_THRESHOLD_MIN),
			max: String(STOP_THRESHOLD_MAX),
			step: "1",
		});
		return {
			key,
			box,
			field: el("fox-field", { label: `${label} ` }, box),
			/** What the box last showed of the hub's: one still at it follows the hub. */
			shown: "",
		};
	});
	readonly #totalLine = el("p.sub");
	readonly #totalForm = el("fox-form");
	readonly #totalBox = el("input", {
		type: "number",
		name: "total",
		min: "0.01",
		max: String(USD_MAX),
		step: "any",
		placeholder: "automatic",
	});
	/** As the thresholds' `shown`. */
	#totalShown = "";
	readonly #delete = el("fox-confirm", {
		label: "Delete",
		confirm: "Confirm delete",
		cancel: "Cancel",
		variant: "danger",
		small: "",
		note: "Deletes this agent and its login",
	});

	set view(v: AgentCardView) {
		this.#view = v;
		this.#render();
	}
	get agent(): string {
		return this.#view?.agent.id ?? "";
	}

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.#thresholdForm.append(
			el(
				"div.wt-row",
				{},
				...this.#thresholds.map((t) => t.field),
				el("button", { type: "submit" }, "Save thresholds"),
			),
		);
		this.#thresholdForm.submit = (d) =>
			this.#saveThresholds({
				five_hour: Number(formText(d, "five_hour")),
				seven_day: Number(formText(d, "seven_day")),
			});
		this.#totalForm.append(
			el(
				"div.wt-row",
				{},
				el(
					"fox-field",
					{ label: "5-hour total in USD (empty = automatic) " },
					this.#totalBox,
				),
				el("button", { type: "submit" }, "Save total"),
			),
		);
		this.#totalForm.submit = (d) => {
			const text = formText(d, "total").trim();
			return this.#saveTotal(text ? Number(text) : null);
		};
		this.#labelForm.append(
			el(
				"div.wt-row",
				{},
				el("fox-field", { label: "Account label " }, this.#labelBox),
				el("button", { type: "submit" }, "Save label"),
			),
		);
		this.#labelForm.submit = (d) => this.#saveLabel(formText(d, "label"));
		this.#delete.addEventListener("fox-confirm", (e) =>
			answer(e, this.#deleteAgent()),
		);
		this.#section.append(
			el("div.agent-head", {}, this.#title, this.#delete),
			this.#labelForm,
			this.#thresholdForm,
			this.#totalLine,
			this.#totalForm,
		);
		this.replaceChildren(this.#section);
		this.#render();
	}

	#deleteAgent(): Promise<unknown> {
		const agent = this.agent;
		return runCommand(this, () => this.command?.("agent.delete", { agent }));
	}

	async #saveThresholds(thresholds: StopThresholds) {
		const v = this.#view;
		if (!v) return;
		await request<AgentThresholdsDetail>(this, "fox-agent-thresholds", {
			runner: v.runner,
			agent: v.agent.id,
			thresholds,
		});
	}

	async #saveTotal(total: number | null) {
		const v = this.#view;
		if (!v) return;
		await request<AgentTotalDetail>(this, "fox-agent-total", {
			runner: v.runner,
			agent: v.agent.id,
			total,
		});
	}

	async #saveLabel(label: string) {
		const agent = this.agent;
		await runCommand(this, () =>
			this.command?.("agent.label", { agent, label }),
		);
	}

	#render() {
		const v = this.#view;
		if (!this.#built || !v) return;
		const a = v.agent;
		const grok = a.kind === "grok";
		const known = !!a.claude.account;
		// Grok has no 5-hour window: no threshold for it, no total.
		const fiveHour = known && !grok;
		this.#section.dataset.agent = a.id;
		setText(this.#title, `${a.kind} · ${a.id}`);
		this.#labelForm.hidden = !grok;
		const label = a.label ?? "";
		if (this.#labelBox.value === this.#labelShown) this.#labelBox.value = label;
		this.#labelShown = label;
		this.#thresholdForm.hidden = !known;
		for (const t of this.#thresholds) {
			// Hidden, it still sends the value the hub has.
			t.field.hidden = grok && t.key === "five_hour";
			const hubs = String(a.thresholds[t.key]);
			if (t.box.value === t.shown) t.box.value = hubs;
			t.shown = hubs;
		}
		this.#totalForm.hidden = !fiveHour;
		showText(this.#totalLine, fiveHour ? totalText(a.total) : "");
		const typed = a.total?.manual ? String(a.total.usd) : "";
		if (this.#totalBox.value === this.#totalShown) this.#totalBox.value = typed;
		this.#totalShown = typed;
		this.#delete.title = v.commands
			? ""
			: "Pair this browser with this runner first";
	}
}

customElements.define("fox-agent-details", FoxAgentDetails);

declare global {
	interface HTMLElementTagNameMap {
		"fox-agent-details": FoxAgentDetails;
	}
	interface HTMLElementEventMap {
		"fox-agent-thresholds": CustomEvent<AgentThresholdsDetail>;
		"fox-agent-total": CustomEvent<AgentTotalDetail>;
	}
}
