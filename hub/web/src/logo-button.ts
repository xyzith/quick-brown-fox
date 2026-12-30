import { el, pageVersion } from "./dom.ts";
import type { FoxMascot } from "./mascot.ts";

/**
 * The header's logo (FOX-318): shows and hides `mascot`; pressed = shown, which
 * only assistive technology is told: the logo looks the same either way.
 */
export function logoButton(mascot: FoxMascot): HTMLButtonElement {
	const b = el(
		"button.plain.logo",
		{ "aria-label": "Brom Fox", title: "Brom Fox" },
		el("img", {
			src: `/admin/assets/${pageVersion()}/app-any-192.png`,
			alt: "",
		}),
	);
	const sync = () => b.setAttribute("aria-pressed", String(mascot.shown));
	b.onclick = () => {
		mascot.toggle();
		sync();
	};
	sync();
	return b;
}
