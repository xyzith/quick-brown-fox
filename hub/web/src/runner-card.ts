import {
	AGENT_KINDS,
	type AgentKind,
	type AgentView,
	dateTimeText,
	RETENTION_MAX_DAYS,
	RUNNER_LIMIT_MAX,
	RUNNER_LIMIT_MIN,
	type RunnerId,
	type RunnerInstall,
	type RunnerSettings,
	type RunnerShutdown,
	type RunnerUpdate,
} from "../../../shared/src/index.ts";
import type { AgentCardView } from "./agent-card.ts";
import "./agent-card.ts";
import "./agent-details.ts";
import "./confirm.ts";
import {
	answer,
	BusyKeys,
	el,
	icon,
	reconcile,
	request,
	setText,
} from "./dom.ts";
import { formText } from "./form.ts";
import { HubValue } from "./hub-value.ts";
import {
	emitErrors,
	NotPairedError,
	type RunnerCommand,
	runCommand,
} from "./runner-command.ts";
import type { PairedRunner } from "./runners.ts";

/** What the page knows of a runner now (the hub's {t:"runner"} frame). */
export interface RunnerCardView {
	online: boolean;
	autoStart?: boolean;
	/** While it prepares for a shutdown of its machine (FOX-262). */
	shutdown?: RunnerShutdown;
	/** While it is behind the hub's version (FOX-416). */
	update?: RunnerUpdate;
	/** Its agents (FOX-177), in the order they were added. */
	agents: AgentView[];
	/** Its claude config dir and repo root while online (FOX-107). */
	install?: RunnerInstall;
	/** Its claude CLI's version while online (FOX-223). */
	claudeVersion?: string;
	/** Tickets it may run at once (the hub's limits). */
	limit?: number;
	/** Test jobs it may run at once (the hub's test limits, FOX-122). */
	testLimit?: number;
	/** Days it keeps archived sessions, as it said while online (FOX-108). */
	retentionDays?: number;
	/** Each listed repo and whether this runner handles it (FOX-149). */
	repos?: { name: string; on: boolean }[];
	/** This browser may command it (paired with it, and it is online). */
	commands: boolean;
}

/** How far a runner is with preparing for a shutdown (FOX-262). */
const shutdownText = ({ busy }: RunnerShutdown) =>
	busy ? `preparing to shut down · ${busy} busy` : "safe to shut down";

/** What holds a runner's update (FOX-416); nothing any more: it is under way. */
const updateText = ({ busy, pausing, failed }: RunnerUpdate) => {
	if (failed !== undefined) return `Update failed: ${failed}`;
	if (!busy) return "Updating";
	return `${pausing ? "Pausing to update" : "Update waiting"} · ${busy} busy`;
};

/** A setting that is a whole number from `min` to `max`. */
const numberBox = (name: string, min: number, max: number) =>
	new HubValue(
		el("input", {
			type: "number",
			name,
			required: true,
			min: String(min),
			max: String(max),
			step: "1",
		}),
	);

/** detail of `fox-runner-settings`: what the owner changed, saved all or nothing (FOX-303). */
export interface RunnerSettingsDetail {
	runner: RunnerId;
	settings: RunnerSettings;
}

/** detail of `fox-runner-rename`. */
export interface RunnerRenameDetail {
	runner: RunnerId;
	name: string;
}

/**
 * <fox-runner-card>: one runner's card in the Runner tab (FOX-105; FOX-106:
 * one per pairing record, any number). The card itself (FOX-165) shows only
 * a row with a grip to drag it by (`<fox-runners>` does the reordering), its
 * name, online, its claude CLI's version (FOX-223) and 「Details」; a row with
 * the auto-start state, its switch and 「Prepare to shut down」 (FOX-262); while it
 * is behind the hub's version, a row that says what its update waits for or
 * why it failed, with 「Pause and update」 (FOX-416); its agents (FOX-177: one `<fox-agent-card>` each, with its login and quota;
 * 「No agents yet」 when it has none); and 「Add agent」. The details dialog
 * (a modal `<dialog>`) holds the rest: 「Rename」, pairing code, install, the
 * settings, 「Pair with this browser」 and Revoke; it is updated in place
 * like the card. What the runner and its agents take is set in
 * `<fox-ability-matrix>`.
 *
 * The settings are one form with one Save (FOX-303), off while nothing is
 * changed: max concurrent tickets and test jobs, retention, its repos
 * (FOX-149) and one `<fox-agent-details>` per agent (FOX-224). Save sends
 * only what was changed.
 *
 * `<fox-runners>` sets `record`, `view`, `command` and `pairable`; the card
 * fires `fox-runner-settings` ({runner, settings}: the hub's settings),
 * `fox-runner-rename` ({runner, name}) and `fox-runner-revoke` (a pub) with
 * `request`, `fox-runner-pair` (the runner id) and `fox-runner-error`.
 * Built once and updated in place: every box keeps what is typed.
 */
export class FoxRunnerCard extends HTMLElement {
	#record?: PairedRunner;
	#view: RunnerCardView = { online: false, agents: [], commands: false };
	command?: RunnerCommand;
	#pairable = false;
	#built = false;
	readonly #out = new BusyKeys();
	readonly #article = el("article.runner-card", { tabindex: "0" });
	readonly #name = el("strong");
	readonly #online = el("span.runner-online");
	readonly #dialog = el("dialog.runner-dialog");
	readonly #dialogName = el("strong");
	readonly #dialogOnline = el("span.dialog-online");
	readonly #code = el("span.runner-code");
	readonly #approved = el("span.sub");
	readonly #installClaude = el("span.install-claude");
	readonly #installRepos = el("span.install-repos");
	readonly #install = el(
		"div.runner-install.sub",
		{},
		"Claude config ",
		this.#installClaude,
		" · Repo root ",
		this.#installRepos,
	);
	/** Each agent's sections, on the card and in the dialog, by agent id. */
	readonly #agentParts = new Map<
		string,
		[
			HTMLElementTagNameMap["fox-agent-card"],
			HTMLElementTagNameMap["fox-agent-details"],
		]
	>();
	readonly #agents = el("div.runner-agents");
	readonly #agentDetails = el("div.agents-details");
	readonly #noAgents = el("p.sub", {}, "No agents yet");
	/** The kind 「Add agent」 adds. */
	readonly #kind = el(
		"select",
		{ name: "kind", "aria-label": "Kind" },
		...AGENT_KINDS.map((k) => el("option", { value: k }, k)),
	);
	readonly #addAgent = el("button.small", {}, "Add agent");
	readonly #limit = numberBox("limit", RUNNER_LIMIT_MIN, RUNNER_LIMIT_MAX);
	readonly #testLimit = numberBox(
		"testLimit",
		RUNNER_LIMIT_MIN,
		RUNNER_LIMIT_MAX,
	);
	/** FOX-108: a setting of the runner itself, so a signed command to it. */
	readonly #retention = numberBox("retention", 0, RETENTION_MAX_DAYS);
	/** The one Save of every setting in the dialog (FOX-303). */
	readonly #save = el("button.small.primary", { type: "submit" }, "Save");
	/** One checkbox per listed repo (FOX-149), by repo name. */
	readonly #repoBoxes = new Map<
		string,
		{ label: HTMLLabelElement; on: HubValue }
	>();
	readonly #repos = el("div.runner-repos");
	readonly #reposText = document.createTextNode("Repos ");
	readonly #autoState = el("span.autostart-state");
	readonly #claudeVersion = el("span.runner-claude-version.sub");
	readonly #autoToggle = el("button.small");
	readonly #prepare = el("button.small", {}, "Prepare to shut down");
	readonly #updateState = el("span.update-state");
	readonly #pauseUpdate = el("button.small", {}, "Pause and update");
	readonly #updateRow = el(
		"div.runner-update",
		{},
		this.#updateState,
		this.#pauseUpdate,
	);
	readonly #renameButton = el("button.small", {}, "Rename");
	readonly #renameBox = el("input", {
		name: "name",
		required: true,
		maxlength: "64",
		autocomplete: "off",
	});
	readonly #renameForm = el("fox-form", { hidden: true });
	readonly #actions = el("div.runner-actions");
	#actionsKey = "";

	/** This card's runner as /admin/api/runners lists it. */
	set record(r: PairedRunner) {
		this.#record = r;
		this.#render();
	}
	get record(): PairedRunner | undefined {
		return this.#record;
	}
	get runner(): RunnerId {
		return this.#record?.id ?? "";
	}
	/** The details dialog is open (a reorder must not move this card then). */
	get detailsOpen(): boolean {
		return this.#dialog.open;
	}
	closeDetails() {
		this.#dialog.close();
	}
	set view(v: RunnerCardView) {
		this.#view = v;
		this.#render();
	}
	set pairable(v: boolean) {
		this.#pairable = v;
		this.#render();
	}

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.#addAgent.onclick = () =>
			void this.#out.run(
				"agent.add",
				this.#addAgent,
				runCommand(this, () =>
					this.command?.("agent.add", {
						kind: this.#kind.value as AgentKind,
					}),
				),
			);
		const settings = el(
			"fox-form",
			{},
			el(
				"div.wt-row",
				{},
				el("fox-field", { label: "Max concurrent tickets " }, this.#limit.box),
				el(
					"fox-field",
					{ label: "Max concurrent test jobs " },
					this.#testLimit.box,
				),
				el(
					"fox-field",
					{ label: "Delete archived sessions after (days, 0 = never) " },
					this.#retention.box,
				),
			),
			this.#repos,
			this.#agentDetails,
			el("div.runner-actions", {}, this.#save),
		);
		settings.submit = () => this.#saveSettings();
		settings.settled = () => this.#checkSave();
		settings.addEventListener("input", () => this.#checkSave());
		const cancelRename = el("button", { type: "button" }, "Cancel");
		cancelRename.onclick = () => {
			this.#renameForm.hidden = true;
		};
		this.#renameForm.append(
			el(
				"div.wt-row",
				{},
				el("fox-field", { label: "Name " }, this.#renameBox),
				el("button.primary", { type: "submit" }, "Save"),
				cancelRename,
			),
		);
		this.#renameForm.submit = (d) =>
			request<RunnerRenameDetail>(this, "fox-runner-rename", {
				runner: this.runner,
				name: formText(d, "name").trim(),
			}).then((ok) => {
				if (ok) this.#renameForm.hidden = true;
			});
		// Opens the form (again: keeps what is typed); Cancel closes it.
		this.#renameButton.onclick = () => {
			if (this.#renameForm.hidden)
				this.#renameBox.value = this.#record?.name ?? "";
			this.#renameForm.hidden = false;
			this.#renameBox.focus();
		};
		this.#autoToggle.onclick = () => {
			const on = this.#view.autoStart;
			if (on === undefined || !this.command) return;
			void this.#out.run(
				"autostart",
				this.#autoToggle,
				runCommand(this, () => this.command?.("runner.autostart", { on: !on })),
			);
		};
		this.#prepare.onclick = () => {
			if (!this.command) return;
			void this.#out.run(
				"shutdown",
				this.#prepare,
				runCommand(this, () => this.command?.("runner.shutdown", {})),
			);
		};
		this.#pauseUpdate.onclick = () => {
			if (!this.command) return;
			void this.#out.run(
				"update",
				this.#pauseUpdate,
				runCommand(this, () => this.command?.("runner.update", {})),
			);
		};
		const details = el("button.small", {}, "Details");
		details.onclick = () => this.#dialog.showModal();
		const close = el("button.icon", { "aria-label": "Close" }, icon("x"));
		close.onclick = () => this.#dialog.close();
		this.#dialog.append(
			el(
				"div.runner-head",
				{},
				this.#dialogName,
				" ",
				this.#dialogOnline,
				" ",
				this.#renameButton,
				close,
			),
			this.#renameForm,
			el("div.sub", {}, "Pairing code ", this.#code, " · ", this.#approved),
			this.#install,
			settings,
			this.#actions,
		);
		this.#article.append(
			el(
				"div.runner-head",
				{},
				el(
					"span.grip",
					{ role: "img", "aria-label": "Drag to reorder" },
					icon("grip-vertical"),
				),
				this.#name,
				" ",
				this.#online,
				this.#claudeVersion,
				details,
			),
			el(
				"div.runner-autostart",
				{},
				this.#autoState,
				this.#autoToggle,
				this.#prepare,
			),
			this.#updateRow,
			this.#agents,
			el("div.runner-actions", {}, this.#kind, this.#addAgent),
			this.#dialog,
		);
		this.replaceChildren(this.#article);
		this.#render();
	}

	/** What was edited of the hub's settings, undefined when nothing was. */
	#edited(): RunnerSettings | undefined {
		const s: RunnerSettings = {};
		if (this.#limit.changed) s.limit = Number(this.#limit.value);
		if (this.#testLimit.changed) s.testLimit = Number(this.#testLimit.value);
		const repos = [...this.#repoBoxes].filter(([, { on }]) => on.changed);
		if (repos.length)
			s.repos = Object.fromEntries(
				repos.map(([name, { on }]) => [name, on.box.checked]),
			);
		const agents = [...this.#agentParts].flatMap(([id, [, details]]) => {
			const of = details.settings;
			return of ? [[id, of] as const] : [];
		});
		if (agents.length) s.agents = Object.fromEntries(agents);
		return Object.keys(s).length ? s : undefined;
	}

	/** What was edited of the runner's own settings, as the commands that save it. */
	#editedOfRunner(): { what: string; send: () => Promise<unknown> }[] {
		const edits: { what: string; send: () => Promise<unknown> }[] = [];
		if (this.#retention.changed) {
			const days = Number(this.#retention.value);
			edits.push({
				what: "Archived sessions",
				send: () => this.#command("runner.retention", { days }),
			});
		}
		for (const [agent, [, details]] of this.#agentParts) {
			const { label } = details;
			if (label !== undefined)
				edits.push({
					what: `Account label of ${agent}`,
					send: () => this.#command("agent.label", { agent, label }),
				});
		}
		return edits;
	}

	/**
	 * Saves every edited setting (FOX-303): the hub's in one request, the
	 * runner's own as signed commands. What failed keeps its typed value (its
	 * box still differs from the hub's), and the toast says why.
	 */
	async #saveSettings() {
		const settings = this.#edited();
		const commands = this.#editedOfRunner();
		const saved = await Promise.allSettled([
			settings &&
				request<RunnerSettingsDetail>(this, "fox-runner-settings", {
					runner: this.runner,
					settings,
				}),
			...commands.map(({ what, send }) =>
				send().catch((e: Error) => {
					// The same for every setting: said once, as it is.
					if (e instanceof NotPairedError) throw e;
					throw new Error(`${what}: ${e.message}`);
				}),
			),
		]);
		const errors = saved.flatMap((s) =>
			s.status === "rejected" ? [s.reason as Error] : [],
		);
		// After the hub's reload, which clears the toast.
		if (errors.length || !settings) emitErrors(this, errors);
	}

	/** Save is on while a box differs from what the hub or runner has. */
	#checkSave() {
		if (this.#save.ariaBusy === "true") return;
		this.#save.disabled = !this.#edited() && !this.#editedOfRunner().length;
	}

	/** One labelled checkbox per listed repo, kept by name (focus stays). */
	#renderRepos(repos: { name: string; on: boolean }[]) {
		const labels = repos.map(({ name, on }) => {
			let row = this.#repoBoxes.get(name);
			if (!row) {
				const box = el("input", { type: "checkbox", name: `repo-${name}` });
				row = {
					label: el("label", {}, box, ` ${name}`),
					on: new HubValue(box),
				};
				this.#repoBoxes.set(name, row);
			}
			row.on.follow(String(on));
			return row.label;
		});
		for (const [name, { label }] of this.#repoBoxes)
			if (!labels.includes(label)) this.#repoBoxes.delete(name);
		this.#repos.hidden = repos.length === 0;
		reconcile(this.#repos, [this.#reposText, ...labels]);
	}

	#render() {
		if (!this.#built) return;
		const v = this.#view;
		const main = this.#record;
		const name = main?.name ?? "";
		this.#article.dataset.runner = this.runner;
		const online = v.online ? "online" : "offline";
		setText(this.#name, name);
		setText(this.#dialogName, name);
		setText(this.#online, online);
		setText(this.#dialogOnline, online);
		this.#online.className = `runner-online ${v.online ? "good" : "sub"}`;
		this.#dialogOnline.className = `dialog-online ${v.online ? "good" : "sub"}`;
		setText(this.#code, main?.code ?? "");
		setText(
			this.#approved,
			main ? `approved ${dateTimeText(main.approvedAt)}` : "",
		);
		this.#claudeVersion.hidden = !v.claudeVersion;
		setText(this.#claudeVersion, `Claude CLI ${v.claudeVersion ?? ""}`);
		// The machine's install (FOX-107): shown, set only in the runner's env file.
		const i = v.install;
		this.#install.hidden = !i;
		const dirText = (path = "", dflt = false) =>
			dflt ? `${path} (default)` : path;
		setText(
			this.#installClaude,
			dirText(i?.claudeConfigDir, i?.claudeConfigDefault),
		);
		setText(this.#installRepos, dirText(i?.repoRoot, i?.repoRootDefault));
		this.#renderAgents();
		const text = (n?: number) => (n === undefined ? "" : String(n));
		this.#limit.follow(text(v.limit));
		this.#testLimit.follow(text(v.testLimit));
		// Off until the runner said what it is, and while it cannot be told.
		this.#retention.box.disabled =
			!v.online || !v.commands || v.retentionDays === undefined;
		this.#retention.follow(text(v.retentionDays));
		this.#renderRepos(v.repos ?? []);
		this.#checkSave();
		const on = v.autoStart;
		setText(
			this.#autoState,
			v.shutdown
				? shutdownText(v.shutdown)
				: on === undefined
					? "Auto-start unknown"
					: `Auto-start ${on ? "on" : "paused"}`,
		);
		setText(
			this.#autoToggle,
			on === false ? "Resume auto-start" : "Pause auto-start",
		);
		this.#autoToggle.hidden = on === undefined;
		this.#prepare.hidden = on === undefined || Boolean(v.shutdown);
		const { update } = v;
		this.#updateRow.hidden = !update;
		if (update) {
			setText(this.#updateState, updateText(update));
			// Idle: it updates by itself, unless that just failed.
			this.#pauseUpdate.hidden =
				Boolean(v.shutdown || update.pausing) ||
				(!update.busy && update.failed === undefined);
		}
		for (const b of [
			this.#autoToggle,
			this.#prepare,
			this.#pauseUpdate,
			this.#addAgent,
		])
			if (b.ariaBusy !== "true") b.disabled = !v.online || !v.commands;
		this.#renderRecords(main);
	}

	readonly #command: RunnerCommand = (type, body, timeoutMs) =>
		this.command
			? this.command(type, body, timeoutMs)
			: Promise.reject(new Error("Pair this browser with the runner first"));

	/** Two sections per agent, kept by id (a box keeps its text). */
	#renderAgents() {
		const v = this.#view;
		const name = this.#record?.name ?? "";
		const parts = v.agents.map((agent) => {
			let part = this.#agentParts.get(agent.id);
			if (!part) {
				part = [el("fox-agent-card"), el("fox-agent-details")];
				for (const p of part) p.command = this.#command;
				this.#agentParts.set(agent.id, part);
			}
			const view: AgentCardView = {
				agent,
				runner: this.runner,
				runnerName: name,
				online: v.online,
				commands: v.commands,
			};
			for (const p of part) p.view = view;
			return part;
		});
		for (const [id, part] of this.#agentParts)
			if (!parts.includes(part)) this.#agentParts.delete(id);
		reconcile(
			this.#agents,
			parts.length ? parts.map(([card]) => card) : [this.#noAgents],
		);
		reconcile(
			this.#agentDetails,
			parts.map(([, details]) => details),
		);
	}

	/** Revoke and pair; rebuilt only when they change. */
	#renderRecords(main: PairedRunner | undefined) {
		const key = JSON.stringify([
			main?.pub,
			main?.name,
			this.#view.online,
			this.#pairable,
		]);
		if (key === this.#actionsKey) return;
		this.#actionsKey = key;
		this.#actions.replaceChildren(
			...(main ? [this.#revoke(main)] : []),
			...(this.#view.online && this.#pairable ? [this.#pairButton()] : []),
		);
	}

	#revoke(p: PairedRunner): HTMLElement {
		const key = `revoke:${p.pub}`;
		const b = el("fox-confirm", {
			label: "Revoke",
			confirm: "Confirm revoke",
			cancel: "Cancel",
			variant: "danger",
			small: "",
			title: `Disconnects ${p.name} (${p.code}) at once`,
		});
		b.addEventListener("fox-confirm", (e) =>
			answer(
				e,
				this.#out.track(key, request(this, "fox-runner-revoke", p.pub)),
			),
		);
		const out = this.#out.get(key);
		if (out) b.wait(out);
		return b;
	}

	#pairButton(): HTMLElement {
		const b = el("button.small", {}, "Pair with this browser");
		b.onclick = () => {
			this.dispatchEvent(
				new CustomEvent<RunnerId>("fox-runner-pair", {
					detail: this.runner,
					bubbles: true,
				}),
			);
		};
		return b;
	}
}

customElements.define("fox-runner-card", FoxRunnerCard);

declare global {
	interface HTMLElementTagNameMap {
		"fox-runner-card": FoxRunnerCard;
	}
	interface HTMLElementEventMap {
		"fox-runner-settings": CustomEvent<RunnerSettingsDetail>;
		"fox-runner-rename": CustomEvent<RunnerRenameDetail>;
		"fox-runner-revoke": CustomEvent<string>;
		"fox-runner-pair": CustomEvent<RunnerId>;
	}
}
