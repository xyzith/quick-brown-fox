import {
	badWeeklySettings,
	dateTimeText,
	type Repo,
	type SigningKey,
	signWeeklyConfig,
	ticketRef,
	WEEKDAYS,
	type WeeklyRun,
	type WeeklySettings,
	type WeeklyState,
} from "../../../shared/src/index.ts";
import { type Api, api } from "./api.ts";
import { busyUntil, el, showText } from "./dom.ts";
import { formText } from "./form.ts";
import { sessionHref, ticketHref } from "./router.ts";
import {
	fillSettingRunner,
	runnerLabel,
	type SettingRunner,
} from "./runner-select.ts";
import type { ToastFeed } from "./toast-feed.ts";

/** What the form offers until the owner saved something. */
const DEFAULT = { day: 0, time: "03:00" };

/** What one repo's last check came to: the row's colour and words. */
function resultOf(r: WeeklyRun): { state: string; text: string } {
	if (r.session === undefined)
		return r.error === undefined
			? { state: "open", text: "Asked the runner, no answer yet" }
			: { state: "not-run", text: `Did not run: ${r.error}` };
	if (r.ticket !== undefined) return { state: "drafted", text: "Made a draft" };
	if (r.done) return { state: "nothing", text: "Found nothing worth doing" };
	return r.error === undefined
		? { state: "open", text: "Checking" }
		: { state: "not-run", text: `Did not finish: ${r.error}` };
}

/**
 * <fox-weekly>: the Weekly check section of the Daily tests tab (FOX-261):
 * its settings, signed by this browser on Save, and each repo's last result.
 */
export class FoxWeekly extends HTMLElement {
	key?: SigningKey;
	repos: readonly Repo[] = [];
	runners: readonly SettingRunner[] = [];
	/** The tab's: it shows this section's messages too. */
	toasts!: ToastFeed;
	readonly #api: Api = api("/admin/api/weekly");
	#built = false;
	#loads = 0;
	/** What #fill last put in the form, to tell what the owner changed. */
	#shown?: string;
	readonly #runner = el("select", {
		name: "runner",
		required: true,
		"aria-label": "Runner",
	});
	readonly #day = el(
		"select",
		{ name: "day", required: true, "aria-label": "Day" },
		...WEEKDAYS.map((d, i) => el("option", { value: String(i) }, d)),
	);
	readonly #time = el("input", {
		type: "time",
		name: "time",
		required: true,
		"aria-label": "Time",
	});
	readonly #repos = el(
		"fieldset.weekly-repos",
		{},
		el("legend", {}, "Repos to check"),
	);
	readonly #boxes = new Map<string, HTMLInputElement>();
	readonly #off = el("button", { type: "button" }, "Turn off");
	readonly #form = el("fox-form");
	readonly #status = el("p.sub");
	readonly #list = el("ul.daily-list");

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.#form.append(
			el(
				"div.wt-row",
				{},
				el("fox-field", { label: "Runner " }, this.#runner),
				el("fox-field", { label: "Day " }, this.#day),
				el("fox-field", { label: "Time " }, this.#time),
			),
			this.#repos,
			el(
				"div.weekly-buttons",
				{},
				el("button.primary", { type: "submit" }, "Save"),
				this.#off,
			),
		);
		// Until the first load: the form must not offer defaults over saved settings.
		this.#form.hidden = true;
		this.#form.submit = (d) => this.#save(d);
		this.#off.onclick = () =>
			void busyUntil(
				this.#off,
				this.#change(() => this.#api<WeeklyState>("POST", "/off")),
			);
		this.append(
			el(
				"section.weekly",
				{},
				el("h3", {}, "Weekly check"),
				el(
					"p.sub",
					{},
					"Once a week (the hub's local time) a planning chat looks through each ticked repo for the one refactor most worth doing, and makes at most one low-priority draft for you to approve. If the runner is offline or short of quota at that time, or the last check's draft still waits for you, that week is skipped. Save signs the settings with this browser; the runner only accepts a browser paired with it.",
				),
				this.#status,
				this.#form,
				this.#list,
			),
		);
	}

	async load() {
		const n = ++this.#loads;
		try {
			const state = await this.#api<WeeklyState>("GET");
			if (n === this.#loads) this.#show(state);
		} catch (e) {
			if (n === this.#loads) this.toasts.error((e as Error).message);
		}
	}

	#save(d: FormData): Promise<void> {
		const settings: WeeklySettings = {
			runner: formText(d, "runner"),
			day: Number(d.get("day")),
			time: formText(d, "time"),
			repos: d.getAll("repo").map(String),
		};
		return this.#change(async () => {
			const bad = badWeeklySettings(settings);
			if (bad) throw new Error(bad);
			if (!this.key) throw new Error("No device key");
			const config = await signWeeklyConfig(this.key, settings);
			return this.#api<WeeklyState>("PUT", "", { config });
		});
	}

	/** Runs one write and shows the state it answers. */
	async #change(write: () => Promise<WeeklyState>) {
		try {
			const state = await write();
			this.#loads++; // a load still out is older than this answer
			this.#shown = undefined; // what the form holds is saved now
			this.#show(state);
			this.toasts.error("");
		} catch (e) {
			this.toasts.error((e as Error).message);
		}
	}

	#show(state: WeeklyState) {
		const { settings, next, runs } = state;
		// Asked first: new choices change the form too, which is no owner's edit.
		const edited =
			this.#shown !== undefined && this.#formState() !== this.#shown;
		this.#choices(settings);
		if (!edited) this.#fill(settings);
		this.#form.hidden = false;
		this.#off.hidden = next === undefined;
		showText(
			this.#status,
			settings && next !== undefined
				? `On for ${settings.repos.join(", ")} on ${runnerLabel(this.runners, settings.runner)}. Next check: ${dateTimeText(next)}`
				: "Off: it does not run",
		);
		this.#list.replaceChildren(...runs.map((r) => this.#row(r)));
	}

	/** The runners and repos to pick from. */
	#choices(s: WeeklySettings | null) {
		fillSettingRunner(this.#runner, this.runners, s?.runner);
		const names = this.repos.map((r) => r.name);
		for (const [name, box] of this.#boxes)
			if (!names.includes(name)) {
				box.closest("label")?.remove();
				this.#boxes.delete(name);
			}
		for (const name of names) {
			if (this.#boxes.has(name)) continue;
			const box = el("input", { type: "checkbox", name: "repo", value: name });
			this.#boxes.set(name, box);
			this.#repos.append(el("label", {}, box, ` ${name}`));
		}
	}

	/** Puts the saved settings in the form. */
	#fill(s: WeeklySettings | null) {
		this.#runner.value =
			s?.runner ?? this.runners.find((r) => !r.revoked)?.id ?? "";
		this.#day.value = String(s?.day ?? DEFAULT.day);
		this.#time.value = s?.time ?? DEFAULT.time;
		for (const [name, box] of this.#boxes)
			box.checked = s?.repos.includes(name) ?? false;
		this.#shown = this.#formState();
	}

	#formState(): string {
		return JSON.stringify({
			runner: this.#runner.value,
			day: this.#day.value,
			time: this.#time.value,
			repos: [...this.#boxes].filter(([, b]) => b.checked).map(([n]) => n),
		});
	}

	#row(r: WeeklyRun): HTMLElement {
		const { state, text } = resultOf(r);
		return el(
			`li.daily-row.weekly-row.${state}`,
			{ "data-repo": r.repo },
			el(
				"div.daily-head",
				{},
				el("span.daily-repo-name", {}, r.repo),
				" ",
				el("span.daily-repo-at", {}, dateTimeText(r.at)),
				" ",
				el("span.weekly-result", {}, text),
				r.ticket !== undefined && " ",
				r.ticket !== undefined &&
					el("a.link", { href: ticketHref(r.ticket) }, ticketRef(r.ticket)),
				r.session !== undefined && " ",
				r.session !== undefined &&
					el("a.link", { href: sessionHref(r.session) }, "Open the chat"),
			),
		);
	}
}

customElements.define("fox-weekly", FoxWeekly);

declare global {
	interface HTMLElementTagNameMap {
		"fox-weekly": FoxWeekly;
	}
}
