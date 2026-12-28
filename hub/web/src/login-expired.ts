import { el } from "./dom.ts";

/**
 * <fox-login-expired>: the header's 「登入已過期」 banner (FOX-53), shown
 * instead of the connection status once Access refuses the page's login.
 * Only its 「重新登入」 button leaves the page: a full load, which Access
 * turns into its login (or a silent re-issue while the global session lasts).
 */
class FoxLoginExpired extends HTMLElement {
	connectedCallback() {
		if (this.firstChild) return;
		this.append(
			el("span.bad", {}, "Login expired"),
			" ",
			Object.assign(el("button", {}, "Log in again"), {
				onclick: () => location.reload(),
			}),
		);
	}
}

customElements.define("fox-login-expired", FoxLoginExpired);

declare global {
	interface HTMLElementTagNameMap {
		"fox-login-expired": FoxLoginExpired;
	}
}
