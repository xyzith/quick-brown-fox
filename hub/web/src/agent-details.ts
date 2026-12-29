import {
	AGENT_LABEL_MAX,
	type AgentSettings,
	type AgentView,
	STOP_THRESHOLD_MAX,
	STOP_THRESHOLD_MIN,
	type StopThresholds,
	TICKET_QUOTA_SHARE,
	USD_MAX,
	usdText,
} from "../../../shared/src/index.ts";
import type { AgentCardView } from "./agent-card.ts";
import "./confirm.ts";
import { answer, el, setText, showText } from "./dom.ts";
import "./field.ts";
import { HubValue } from "./hub-value.ts";
import { type RunnerCommand, runCommand } from "./runner-command.ts";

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
 * (a trash icon, a two-step confirm; the runner or hub may refuse it, the
 * toast says why). A Grok account has only a weekly use (FOX-230): its agent
 * shows the 7-day threshold alone and no total, and has an account label box.
 *
 * It stands in the form of `<fox-runner-card>`, whose one Save saves these
 * boxes too (FOX-303): the card sets `view` and `command` and reads what was
 * edited from `settings` (the hub's) and `label` (the runner's). The section
 * fires `fox-runner-error` for the delete command's error ("" once it
 * works). Built once and updated in place: the boxes keep what is typed.
 */
export class FoxAgentDetails extends HTMLElement {
	#view?: AgentCardView;
	command?: RunnerCommand;
	#built = false;
	readonly #section = el("section.agent-details");
	readonly #title = el("strong");
	readonly #label = new HubValue(
		el("input", {
			name: "label",
			maxlength: String(AGENT_LABEL_MAX),
			autocomplete: "off",
			placeholder: "none",
		}),
	);
	readonly #labelField = el(
		"fox-field",
		{ label: "Account label " },
		this.#label.box,
	);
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
			value: new HubValue(box),
			field: el("fox-field", { label: `${label} ` }, box),
		};
	});
	readonly #total = new HubValue(
		el("input", {
			type: "number",
			name: "total",
			min: "0.01",
			max: String(USD_MAX),
			step: "any",
			placeholder: "automatic",
		}),
	);
	readonly #totalField = el(
		"fox-field",
		{ label: "5-hour total in USD (empty = automatic) " },
		this.#total.box,
	);
	readonly #totalLine = el("p.sub");
	readonly #delete = el("fox-confirm", {
		label: "Delete",
		confirm: "Confirm delete",
		cancel: "Cancel",
		variant: "danger",
		small: "",
		icon: "trash-2",
		note: "Deletes this agent and its login",
	});

	set view(v: AgentCardView) {
		this.#view = v;
		this.#render();
	}
	get agent(): string {
		return this.#view?.agent.id ?? "";
	}

	/** What was edited of the hub's settings, undefined when nothing was. */
	get settings(): AgentSettings | undefined {
		const s: AgentSettings = {};
		if (this.#thresholds.some((t) => t.value.changed))
			// Both: a hidden one still has the hub's value.
			s.thresholds = Object.fromEntries(
				this.#thresholds.map((t) => [t.key, Number(t.value.value)]),
			) as unknown as StopThresholds;
		if (this.#total.changed)
			s.total = this.#total.value ? Number(this.#total.value) : null;
		return Object.keys(s).length ? s : undefined;
	}

	/** The account label if it was edited: a command to the runner sets it. */
	get label(): string | undefined {
		return this.#label.changed ? this.#label.value : undefined;
	}

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.#delete.addEventListener("fox-confirm", (e) =>
			answer(e, this.#deleteAgent()),
		);
		this.#section.append(
			el("div.agent-head", {}, this.#title, this.#delete),
			el(
				"div.wt-row",
				{},
				this.#labelField,
				...this.#thresholds.map((t) => t.field),
				this.#totalField,
			),
			this.#totalLine,
		);
		this.replaceChildren(this.#section);
		this.#render();
	}

	#deleteAgent(): Promise<unknown> {
		const agent = this.agent;
		return runCommand(this, () => this.command?.("agent.delete", { agent }));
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
		// A hidden box is off too: it neither blocks the form nor counts as edited.
		this.#labelField.hidden = !grok;
		this.#label.box.disabled = !grok || !v.online || !v.commands;
		this.#label.follow(a.label ?? "");
		for (const t of this.#thresholds) {
			const shown = t.key === "five_hour" ? fiveHour : known;
			t.field.hidden = !shown;
			t.value.box.disabled = !shown;
			t.value.follow(String(a.thresholds[t.key]));
		}
		this.#totalField.hidden = !fiveHour;
		this.#total.box.disabled = !fiveHour;
		this.#total.follow(a.total?.manual ? String(a.total.usd) : "");
		showText(this.#totalLine, fiveHour ? totalText(a.total) : "");
		this.#delete.title = v.commands
			? "Delete"
			: "Pair this browser with this runner first";
	}
}

customElements.define("fox-agent-details", FoxAgentDetails);

declare global {
	interface HTMLElementTagNameMap {
		"fox-agent-details": FoxAgentDetails;
	}
}
