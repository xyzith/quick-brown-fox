import { durationText, type QuotaWindow } from "../../../shared/src/index.ts";
import { el } from "./dom.ts";
import { label, ordered } from "./quota-text.ts";
import { rerunWhile } from "./ticket-util.ts";

/**
 * <fox-quota>: an agent's quota windows (FOX-43), e.g.
 * 「5h 66% (2h10m) · 7d 33% (3d4h)」. A window past its resetsAt shows 0%
 * and no time; while a window shows it re-renders every RERUN_MS (FOX-81),
 * so the times count down and a reset shows up to 30s late. Each
 * percentage is coloured by its use through `--u` (0..1; see `.quota-pct`
 * in app.css: hue from --good to --bad).
 * `brief` (FOX-139, a phone's header) shows one percentage alone: 5h, or 7d
 * for an account without a 5-hour window (FOX-230).
 * The header and `<fox-agent-card>` set `windows` (undefined: nothing to show).
 */
export class FoxQuota extends HTMLElement {
	brief = false;
	#windows?: Record<string, QuotaWindow>;
	#rerun?: ReturnType<typeof setInterval>;

	set windows(w: Record<string, QuotaWindow> | undefined) {
		this.#windows = w;
		this.#render();
	}

	connectedCallback() {
		this.#render();
	}

	disconnectedCallback() {
		clearInterval(this.#rerun);
		this.#rerun = undefined;
	}

	#render() {
		const now = Date.now();
		const parts: (Node | string)[] = [];
		const all = ordered(this.#windows ?? {});
		for (const [name, w] of this.brief ? all.slice(0, 1) : all) {
			const live = w.resetsAt > now;
			const u = live ? Math.min(1, Math.max(0, w.utilization)) : 0;
			const pct = el("span.quota-pct", {}, `${Math.round(u * 100)}%`);
			pct.style.setProperty("--u", String(u));
			if (this.brief) {
				parts.push(pct);
				continue;
			}
			if (parts.length) parts.push(" · ");
			parts.push(
				el(
					"span.quota-win",
					{},
					`${label(name)} `,
					pct,
					live ? ` (${durationText(w.resetsAt - now, { minutes: true })})` : "",
				),
			);
		}
		this.replaceChildren(...parts);
		this.#rerun = rerunWhile(
			this.#rerun,
			parts.length > 0 && this.isConnected,
			() => this.#render(),
		);
	}
}

customElements.define("fox-quota", FoxQuota);

declare global {
	interface HTMLElementTagNameMap {
		"fox-quota": FoxQuota;
	}
}
