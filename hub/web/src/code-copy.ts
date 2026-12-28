import type { ToastFeed } from "./toast-feed.ts";

/**
 * A click anywhere on a markdown code block (`pre.md-code`) inside `host`
 * copies its raw text and says so in the tab's toast (FOX-205). A click
 * that ends a drag selecting text copies nothing and keeps the selection.
 */
export function copyCodeOnClick(host: HTMLElement, toasts: ToastFeed) {
	host.addEventListener("click", (e) => {
		const block = (e.target as Element).closest("pre.md-code");
		if (!block) return;
		// Next task: a click on selected text clears that selection only after
		// this event, a drag's selection is still there then.
		setTimeout(async () => {
			const s = getSelection();
			if (s && !s.isCollapsed && s.containsNode(block, true)) return;
			try {
				await navigator.clipboard.writeText(block.textContent);
				toasts.outcome("Copied", "good");
			} catch (err) {
				toasts.outcome(
					`Could not copy the code: ${(err as Error).message}`,
					"bad",
				);
			}
		});
	});
}
