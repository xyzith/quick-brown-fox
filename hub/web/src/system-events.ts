/**
 * claude's own events the chat shows as small system lines (FOX-12). Pure;
 * no DOM. Shapes are the stream-json stdout of CLI 2.1.336, which is what
 * the runner stores (the transcript's names differ: api_error there is
 * api_retry here). Every other system subtype shows nothing.
 */
import { isObj, num, type Obj, str } from "./guards.ts";

export type SystemEvent =
	| "compact"
	| "hook_error"
	| "api_retry"
	| "task_done"
	| "wakeup";

export interface SystemLine {
	event: SystemEvent;
	text: string;
}

/** A `type: "system"` line → what to show, or nothing. */
export function systemLine(e: Obj): SystemLine | undefined {
	switch (e.subtype) {
		case "compact_boundary": {
			const meta = isObj(e.compact_metadata) ? e.compact_metadata : {};
			const how =
				meta.trigger === "auto"
					? "Auto compact"
					: meta.trigger === "manual"
						? "Manual compact"
						: "Compact";
			const pre = num(meta.pre_tokens);
			return {
				event: "compact",
				text:
					pre === undefined
						? how
						: `${how} · ${pre.toLocaleString("en-US")} tokens before`,
			};
		}
		case "stop_hook_summary": {
			// Never the hooks' commands (local paths), only what went wrong.
			const errors = Array.isArray(e.hook_errors)
				? e.hook_errors.filter((x): x is string => typeof x === "string")
				: [];
			if (errors.length)
				return {
					event: "hook_error",
					text: `Stop hook error: ${errors.join("\n")}`,
				};
			if (e.prevented_continuation !== true) return undefined;
			const why = str(e.stop_reason);
			return {
				event: "hook_error",
				text: `Stop hook prevented continuing${why ? `: ${why}` : ""}`,
			};
		}
		case "api_retry": {
			const n = num(e.attempt);
			const m = num(e.max_retries);
			const err = errorText(e.error);
			return {
				event: "api_retry",
				text: `API retry ${n ?? "?"}/${m ?? "?"}${err ? `: ${err}` : ""}`,
			};
		}
	}
	return undefined;
}

function errorText(err: unknown): string | undefined {
	if (isObj(err)) return str(err.formatted) ?? str(err.message);
	return str(err);
}

/**
 * A user line that is a background task's completion notice (the turn claude
 * opens by itself, or one it takes in mid-turn; decision D1) → its summary.
 */
export function taskNotice(e: Obj, text: string): SystemLine | undefined {
	const origin = isObj(e.origin) ? e.origin : {};
	if (
		origin.kind !== "task-notification" &&
		!text.trimStart().startsWith("<task-notification>")
	)
		return undefined;
	const summary = /<summary>([\s\S]*?)<\/summary>/.exec(text)?.[1]?.trim();
	return {
		event: "task_done",
		text: summary
			? `Background task done: ${unescapeXml(summary)}`
			: "Background task done",
	};
}

/** A command_lifecycle "started" of a scheduler fire → the wake-up line. */
export function wakeupLine(source: unknown): SystemLine | undefined {
	if (source === "loop_wakeup")
		return {
			event: "wakeup",
			text: "Wake-up scheduled by the AI (ScheduleWakeup)",
		};
	if (source === "schedule_wakeup")
		return { event: "wakeup", text: "Scheduled task fired" };
	return undefined;
}

function unescapeXml(s: string): string {
	return s.replace(
		/&(lt|gt|quot|apos|amp);/g,
		(_, n: string) =>
			({ lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" })[n] ?? "",
	);
}
