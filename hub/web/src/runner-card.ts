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
	type RunnerShutdown,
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
import { type RunnerCommand, runCommand } from "./runner-command.ts";
import type { PairedRunner } from "./runners.ts";

/** What the page knows of a runner now (the hub's {t:"runner"} frame). */
export interface RunnerCardView {
	online: boolean;
	autoStart?: boolean;
	/** While it prepares for a shutdown of its machine (FOX-262). */
	shutdown?: RunnerShutdown;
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

/** detail of `fox-runner-limit` and `fox-runner-test-limit`. */
export interface RunnerLimitDetail {
	runner: RunnerId;
	limit: number;
}

/** detail of `fox-runner-repos`: the repos the owner turned on or off (FOX-149). */
export interface RunnerReposDetail {
	runner: RunnerId;
	repos: Record<string, boolean>;
}

/** detail of `fox-runner-rename`. */
export interface RunnerRenameDetail {
	runner: RunnerId;
	name: string;
}

/**
 * <fox-runner-card>: one runner's card in the Runner tab (FOX-105; FOX-106:
 * one per pairing record, any number). The card itself (FOX-165) shows only
 * a grip to drag it by (`<fox-runners>` does the reordering), its name,
 * online, the auto-start state with its switch and 「Prepare to shut down」
 * (FOX-262), its claude CLI's version (FOX-223), its agents (FOX-177: one
 * `<fox-agent-card>` each, with its login and quota; 「No agents yet」 when
 * it has none), 「Add agent」 and 「Details」. The
 * details dialog (a modal `<dialog>`) holds the rest: 「Rename」, pairing
 * code, install, max concurrent tickets and test jobs, retention, its repos
 * (FOX-149), one `<fox-agent-details>` per agent (FOX-224: thresholds,
 * 5-hour total, label, Delete), 「Pair with this browser」 and Revoke; it is
 * updated in place like the card. What the runner and its agents take is
 * set in `<fox-ability-matrix>`.
 *
 * `<fox-runners>` sets `record`, `view`, `command` and `pairable`; the card
 * fires `fox-runner-limit` and `fox-runner-test-limit` (FOX-122: max
 * concurrent test jobs) ({runner, limit}), `fox-runner-repos` ({runner,
 * repos}), `fox-runner-rename` ({runner, name}) and `fox-runner-revoke` (a
 * pub) with `request`, and `fox-runner-pair` (the runner id). Built once and
 * updated in place: the limit and name boxes, and each agent's boxes, keep
 * what is typed.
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
	readonly #limit = el("input", {
		type: "number",
		name: "limit",
		required: true,
		min: String(RUNNER_LIMIT_MIN),
		max: String(RUNNER_LIMIT_MAX),
		step: "1",
	});
	readonly #limitSave = el("button.primary", { type: "submit" }, "Save");
	/** The hub's limit the box last showed (a box still at it follows the hub). */
	#limitShown = "";
	readonly #testLimit = el("input", {
		type: "number",
		name: "testLimit",
		required: true,
		min: String(RUNNER_LIMIT_MIN),
		max: String(RUNNER_LIMIT_MAX),
		step: "1",
	});
	readonly #testLimitSave = el(
		"button.primary",
		{ type: "submit" },
		"Save test jobs",
	);
	#testLimitShown = "";
	readonly #retention = el("input", {
		type: "number",
		name: "retention",
		required: true,
		min: "0",
		max: String(RETENTION_MAX_DAYS),
		step: "1",
	});
	readonly #retentionSave = el(
		"button.primary",
		{ type: "submit" },
		"Save days",
	);
	/** The runner's retention the box last showed (a box still at it follows it). */
	#retentionShown = "";
	/** One checkbox per listed repo (FOX-149), by repo name. */
	readonly #repoBoxes = new Map<string, HTMLLabelElement>();
	readonly #repos = el("div.runner-repos");
	readonly #reposText = document.createTextNode("Repos ");
	readonly #autoState = el("span.autostart-state");
	readonly #claudeVersion = el("div.runner-claude-version.sub");
	readonly #autoToggle = el("button");
	readonly #prepare = el("button", {}, "Prepare to shut down");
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
		const limitForm = el(
			"fox-form",
			{},
			el(
				"div.wt-row",
				{},
				el("fox-field", { label: "Max concurrent tickets " }, this.#limit),
				this.#limitSave,
			),
		);
		this.#limit.oninput = () => this.#checkLimit();
		limitForm.submit = (d) =>
			request<RunnerLimitDetail>(this, "fox-runner-limit", {
				runner: this.runner,
				limit: Number(formText(d, "limit")),
			});
		const testLimitForm = el(
			"fox-form",
			{},
			el(
				"div.wt-row",
				{},
				el(
					"fox-field",
					{ label: "Max concurrent test jobs " },
					this.#testLimit,
				),
				this.#testLimitSave,
			),
		);
		this.#testLimit.oninput = () => this.#checkLimit();
		testLimitForm.submit = (d) =>
			request<RunnerLimitDetail>(this, "fox-runner-test-limit", {
				runner: this.runner,
				limit: Number(formText(d, "testLimit")),
			});
		// FOX-108: a setting of the runner itself, so a signed command to it.
		const retentionForm = el(
			"fox-form",
			{},
			el(
				"div.wt-row",
				{},
				el(
					"fox-field",
					{ label: "Delete archived sessions after (days, 0 = never) " },
					this.#retention,
				),
				this.#retentionSave,
			),
		);
		retentionForm.form.classList.add("runner-retention");
		this.#retention.oninput = () => this.#checkRetention();
		retentionForm.submit = async (d) => {
			const days = Number(formText(d, "retention"));
			await runCommand(this, () =>
				this.command?.("runner.retention", { days }),
			);
		};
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
			limitForm,
			testLimitForm,
			retentionForm,
			this.#repos,
			this.#agentDetails,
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
				details,
			),
			el(
				"div.runner-autostart",
				{},
				this.#autoState,
				this.#autoToggle,
				this.#prepare,
			),
			this.#claudeVersion,
			this.#agents,
			el("div.runner-actions", {}, this.#kind, this.#addAgent),
			this.#dialog,
		);
		this.replaceChildren(this.#article);
		this.#render();
	}

	/**
	 * The owner ticked or cleared a repo (FOX-149): off while the hub saves
	 * it; refused, the box goes back to the hub's value (the toast says why).
	 */
	async #saveRepo(repo: string, box: HTMLInputElement) {
		box.disabled = true;
		try {
			await request<RunnerReposDetail>(this, "fox-runner-repos", {
				runner: this.runner,
				repos: { [repo]: box.checked },
			});
		} catch {}
		box.disabled = false;
		this.#render();
	}

	/** One labelled checkbox per listed repo, kept by name (focus stays). */
	#renderRepos(repos: { name: string; on: boolean }[]) {
		const labels = repos.map(({ name, on }) => {
			let label = this.#repoBoxes.get(name);
			if (!label) {
				const box = el("input", { type: "checkbox", name: `repo-${name}` });
				box.onchange = () => void this.#saveRepo(name, box);
				label = el("label", {}, box, ` ${name}`);
				this.#repoBoxes.set(name, label);
			}
			const box = label.querySelector("input") as HTMLInputElement;
			if (!box.disabled) box.checked = on;
			return label;
		});
		for (const [name, label] of this.#repoBoxes)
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
		const limit = v.limit === undefined ? "" : String(v.limit);
		if (this.#limit.value === this.#limitShown) this.#limit.value = limit;
		this.#limitShown = limit;
		const testLimit = v.testLimit === undefined ? "" : String(v.testLimit);
		if (this.#testLimit.value === this.#testLimitShown)
			this.#testLimit.value = testLimit;
		this.#testLimitShown = testLimit;
		this.#checkLimit();
		const days = v.retentionDays === undefined ? "" : String(v.retentionDays);
		if (this.#retention.value === this.#retentionShown)
			this.#retention.value = days;
		this.#retentionShown = days;
		this.#checkRetention();
		this.#renderRepos(v.repos ?? []);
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
		for (const b of [this.#autoToggle, this.#prepare, this.#addAgent])
			if (b.ariaBusy !== "true") b.disabled = !v.online || !v.commands;
		this.#renderRecords(main);
	}

	/** Two sections per agent, kept by id (a box keeps its text). */
	#renderAgents() {
		const v = this.#view;
		const name = this.#record?.name ?? "";
		const command: RunnerCommand = (type, body, timeoutMs) =>
			this.command
				? this.command(type, body, timeoutMs)
				: Promise.reject(new Error("Pair this browser with the runner first"));
		const parts = v.agents.map((agent) => {
			let part = this.#agentParts.get(agent.id);
			if (!part) {
				part = [el("fox-agent-card"), el("fox-agent-details")];
				for (const p of part) p.command = command;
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

	/** 儲存 is on once a box differs from the hub's limit (by number: "03" is 3). */
	#checkLimit() {
		const same = (box: HTMLInputElement, hub?: number) => {
			const v = box.value.trim();
			return v !== "" && Number(v) === hub;
		};
		this.#limitSave.disabled = same(this.#limit, this.#view.limit);
		this.#testLimitSave.disabled = same(this.#testLimit, this.#view.testLimit);
	}

	/** Save is on while the runner can be told and the box differs from its value. */
	#checkRetention() {
		const v = this.#retention.value.trim();
		const view = this.#view;
		this.#retention.disabled = !view.online || !view.commands;
		this.#retentionSave.disabled =
			this.#retention.disabled ||
			(v !== "" && Number(v) === view.retentionDays);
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
		const b = el("button", {}, "Pair with this browser");
		b.onclick = () => {
			// The pairing card shows over the cards, not behind the modal.
			this.#dialog.close();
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
		"fox-runner-limit": CustomEvent<RunnerLimitDetail>;
		"fox-runner-test-limit": CustomEvent<RunnerLimitDetail>;
		"fox-runner-repos": CustomEvent<RunnerReposDetail>;
		"fox-runner-rename": CustomEvent<RunnerRenameDetail>;
		"fox-runner-revoke": CustomEvent<string>;
		"fox-runner-pair": CustomEvent<RunnerId>;
	}
}
