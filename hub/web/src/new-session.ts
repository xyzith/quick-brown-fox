import type {
	Repo,
	RunnerId,
	SessionCreate,
} from "../../../shared/src/index.ts";
import { firstMessageAttach } from "./attach.ts";
import { backButton } from "./back-button.ts";
import { el } from "./dom.ts";
import { formText } from "./form.ts";
import {
	lastRepo,
	noReposNote,
	rememberRepo,
	repoCwd,
	repoSelect,
	type Store,
} from "./repos.ts";
import {
	type ChatRunner,
	fillAgentSelect,
	fillRunnerSelect,
} from "./runner-select.ts";

const LS_MODE = "fox.mode";
type Mode = "plain" | "worktree" | "manager" | "planner";
/** The submit button's text by mode, "Start" for the rest (FOX-254). */
const START: Partial<Record<string, string>> = {
	plain: "Start plain chat",
	planner: "Start planning",
};
const MODES: [Mode, string][] = [
	["plain", "Plain (in place)"],
	["worktree", "Own worktree (new branch fox/…)"],
	["manager", "Manager (hands work to worktree workers, edits no files)"],
	[
		"planner",
		"Planner (discusses requirements, writes ticket drafts, edits no files)",
	],
];

export interface NewSessionDeps {
	store: Store;
	repos: readonly Repo[];
	/**
	 * The runners to offer (FOX-106: every one not revoked; FOX-121: that
	 * takes new chats), in the owner's order, with their agents (FOX-177).
	 */
	runners(): readonly ChatRunner[];
	/** The List button: back to the session list (a phone shows the form alone, FOX-139). */
	back(): void;
	/** Sends session.create; rejects if it failed (the caller shows why). */
	create(body: SessionCreate): Promise<void>;
}

/** The 對話 tab's 新對話 form: repo from the list, mode, first message and its images. */
export function newSessionPane(deps: NewSessionDeps): HTMLElement {
	const { store } = deps;
	const cwd = repoSelect(lastRepo(store, deps.repos), store, deps.repos, "cwd");
	const saved = store.get(LS_MODE);
	const mode = el(
		"select",
		{ name: "mode" },
		...MODES.map(([v, label]) =>
			el("option", { value: v, selected: v === saved }, label),
		),
	);
	const base = el("input", {
		name: "base",
		placeholder: "Base branch (empty = current branch)",
		spellcheck: "false",
		autocapitalize: "off",
	});
	const start = el("button", { type: "submit", disabled: !deps.repos.length });
	const syncMode = () => {
		base.hidden = mode.value !== "worktree";
		start.textContent = START[mode.value] ?? "Start";
		// Outlined for a plain chat, so it does not look like planning a ticket.
		start.classList.toggle("primary", mode.value !== "plain");
	};
	// Saved right away: a list refresh re-renders this form from storage.
	mode.onchange = () => {
		store.set(LS_MODE, mode.value);
		syncMode();
	};
	syncMode();
	// FOX-59: any runner takes any session; none chosen = the hub's order.
	const runner = el(
		"select",
		{ name: "runner" },
		el("option", { value: "" }, "Auto (by the runner order)"),
	);
	fillRunnerSelect(runner, deps.runners());
	// FOX-177: the chosen runner's agents with Chat on; none chosen = its first.
	const agent = el(
		"select",
		{ name: "agent" },
		el("option", { value: "" }, "Auto (first agent)"),
	);
	const agentField = el("fox-field", { label: "Agent" }, agent);
	const syncAgents = () =>
		fillAgentSelect(
			agent,
			deps.runners().find((r) => r.id === runner.value),
		);
	runner.addEventListener("change", syncAgents);
	const prompt = el("textarea", {
		name: "prompt",
		rows: "5",
		placeholder: "First message…",
	});
	// FOX-95: the first message may carry images, like any message; a
	// refusal bubbles up as fox-attach-error for the tab's toast.
	const attach = firstMessageAttach(prompt, start);
	const form = el(
		"fox-form",
		{},
		el("fox-field", { label: "Directory" }, cwd),
		el("fox-field", { label: "Runner" }, runner),
		agentField,
		...noReposNote(deps.repos),
		el("div.wt-row", {}, el("fox-field", { label: "Mode" }, mode), base),
		el("fox-field", { label: "Prompt", required: true }, prompt),
		attach,
		start,
	);
	form.submit = (d) => {
		const m = formText(d, "mode");
		const b = formText(d, "base").trim();
		// The list as it is now: <fox-chat> swaps in a new one (FOX-128).
		const repos = deps.repos;
		rememberRepo(store, formText(d, "cwd"), repos);
		store.set(LS_MODE, m);
		const r = formText(d, "runner");
		const a = formText(d, "agent");
		return deps.create({
			cwd: repoCwd(formText(d, "cwd"), repos),
			prompt: formText(d, "prompt").trim(),
			...(attach.images.length > 0 && { images: attach.images }),
			...(r && { runner: r as RunnerId }),
			...(r && a && { agent: a }),
			...(m === "worktree" && { worktree: b ? { base: b } : {} }),
			...(m === "manager" && { manager: true }),
			...(m === "planner" && { planner: true }),
		});
	};
	syncAgents();
	const back = backButton(() => deps.back());
	return el("section.pane.new", {}, back, el("h2", {}, "New chat"), form);
}
