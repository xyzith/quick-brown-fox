import type { AgentView, RunnerId } from "../../../shared/src/index.ts";
import { el, reconcile, setText } from "./dom.ts";

/**
 * Makes `select`'s options the runners given, by name (FOX-106: runners
 * come, go and are renamed while a form is open). Kept in place: an
 * option already there stays the same node (the choice stays), and an
 * option with value "" (「Auto」) stays first.
 */
export function fillRunnerSelect(
	select: HTMLSelectElement,
	runners: readonly { id: RunnerId; name: string }[],
) {
	const had = new Map([...select.options].map((o) => [o.value, o]));
	const auto = had.get("");
	reconcile(select, [
		auto,
		...runners.map((r) => {
			const o = had.get(r.id) ?? el("option", { value: r.id });
			setText(o, r.name);
			return o;
		}),
	]);
}

/** A runner as a setting names it: kept, marked, once revoked (FOX-106). */
export interface SettingRunner {
	id: RunnerId;
	name: string;
	revoked?: boolean;
}

/** Runner `id`'s name (「Lab (revoked)」; the id for one not in `runners`). */
export function runnerLabel(
	runners: readonly SettingRunner[],
	id: RunnerId,
): string {
	const r = runners.find((x) => x.id === id);
	if (!r) return id;
	return r.revoked ? `${r.name} (revoked)` : r.name;
}

/**
 * Makes `select`'s options every runner not revoked, and the `saved` one
 * even if revoked (FOX-126); what was chosen stays.
 */
export function fillSettingRunner(
	select: HTMLSelectElement,
	runners: readonly SettingRunner[],
	saved?: RunnerId,
) {
	const value = select.value;
	reconcile(
		select,
		runners
			.filter((r) => !r.revoked || r.id === saved)
			.map((r) => el("option", { value: r.id }, runnerLabel(runners, r.id))),
	);
	if (value) select.value = value;
}

/** A runner as the 新對話 form offers it: its chat-taking agents too (FOX-177). */
export interface ChatRunner {
	id: RunnerId;
	name: string;
	agents?: readonly AgentView[];
}

/**
 * Makes `select`'s options the agents of `runner` with Chat on (FOX-177),
 * after its 「Auto」 option (the runner's first such agent), kept in place
 * like fillRunnerSelect; hidden while no runner is chosen.
 */
export function fillAgentSelect(
	select: HTMLSelectElement,
	runner: ChatRunner | undefined,
) {
	const label = select.closest("fox-field");
	if (label) label.hidden = !runner;
	fillRunnerSelect(
		select,
		(runner?.agents ?? [])
			.filter((a) => a.caps.chat)
			.map((a) => ({ id: a.id as RunnerId, name: `${a.kind} · ${a.id}` })),
	);
}
