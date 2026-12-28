/**
 * One chat item → its element. Only assistant text goes through markdown;
 * user messages and tool input / output stay as typed (text nodes).
 */
import { durationText, resetText } from "../../../shared/src/index.ts";
import "./diff-view.ts";
import { el, setText } from "./dom.ts";
import "./thumbs.ts";
import { renderMarkdown } from "./markdown.ts";
import { plural } from "./plural.ts";
import type { SystemEvent } from "./system-events.ts";
import type { ChatImage, ChatItem } from "./view.ts";

/** <fox-thumbs> for these images (FOX-15). */
export function thumbs(images: ChatImage[]): HTMLElement {
	const t = el("fox-thumbs");
	t.images = images;
	return t;
}

/** Extra classes of a system item's line (FOX-12). */
const SYS_CLASS: Partial<Record<SystemEvent, string>> = {
	compact: ".divider",
	hook_error: ".bad",
};

function fmtCost(usd?: number) {
	return usd === undefined ? "" : `$${usd.toFixed(usd < 0.1 ? 4 : 2)}`;
}

/** When it happened, in the browser's local time; nothing when not recorded. */
const timeEl = (at?: number) =>
	at !== undefined &&
	el("time", { datetime: new Date(at).toISOString() }, resetText(at));

/** Writes the times in `box` anew: on a new day the earlier ones need their date. */
export function redate(box: HTMLElement) {
	for (const t of box.querySelectorAll("time"))
		setText(t, resetText(Date.parse(t.dateTime)));
}

export function renderItem(item: ChatItem): HTMLElement {
	switch (item.kind) {
		case "init":
			return el(
				"div.meta",
				{},
				`Session started · ${item.model ?? "?"} · ${item.cwd ?? ""}`,
			);
		case "user":
			return el(
				"div.msg.user",
				{},
				timeEl(item.at),
				item.text,
				item.images && thumbs(item.images),
			);
		case "assistant":
			return el(
				"div.msg.assistant.md",
				{},
				timeEl(item.at),
				...renderMarkdown(item.text),
			);
		case "tool": {
			// Edit / Write show what they changed, open; other tools stay closed.
			const d = el(
				"details.tool",
				{ "data-tool": item.id, open: Boolean(item.diff) },
				el(
					"summary",
					{},
					timeEl(item.at),
					el("span.tool-name", {}, item.name),
					" ",
					el("span.tool-sum", {}, item.summary),
				),
			);
			if (item.diff) {
				const diff = el("fox-diff");
				diff.diff = item.diff;
				d.append(diff);
			}
			fillToolResult(d, item);
			return d;
		}
		case "result": {
			const [cls, label] = item.interrupted
				? ["interrupted", "Interrupted"]
				: item.ok
					? ["ok", "Done"]
					: ["err", `Error: ${item.text ?? ""}`];
			return el(
				`div.result.${cls}`,
				{},
				label,
				[
					item.durationMs === undefined ? "" : durationText(item.durationMs),
					fmtCost(item.costUsd),
					item.turns ? plural(item.turns, "turn") : "",
				]
					.filter(Boolean)
					.map((s) => ` · ${s}`)
					.join(""),
				item.at !== undefined && " · ",
				timeEl(item.at),
			);
		}
		case "notice":
			return el("div.meta", {}, item.text);
		case "system": {
			// A compaction is a divider (its text between two rules); the rest
			// are small centred lines, a hook's failure in the bad colour.
			const cls = SYS_CLASS[item.event] ?? "";
			const text =
				item.event === "compact" ? el("span", {}, item.text) : item.text;
			return el(`div.sys${cls}`, { "data-event": item.event }, text);
		}
		case "ask":
			throw new Error("ask items are <fox-ask-card>s");
	}
}

export function fillToolResult(
	d: HTMLElement,
	item: Extract<ChatItem, { kind: "tool" }>,
) {
	if (!item.result || d.getAttribute("data-done")) return;
	d.setAttribute("data-done", "1");
	if (item.result.isError) d.className += " err";
	// The result may have swapped in the real patch, or marked it 未套用.
	const diff = d.querySelector("fox-diff");
	if (diff && item.diff) diff.diff = item.diff;
	// A real patch says what a success did; else the result text is shown.
	const images = item.result.images;
	if (!item.diff?.fromResult && (item.result.preview || !images))
		d.append(el("pre", {}, item.result.preview || "(no output)"));
	// A tool that read an image shows it, open (FOX-15).
	if (images) {
		d.append(thumbs(images));
		d.setAttribute("open", "");
	}
}
