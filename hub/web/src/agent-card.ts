import {
	type AgentView,
	dateTimeText,
	type RunnerClaude,
	type RunnerId,
	type RunnerLogin,
	rejectedUntil,
	resetText,
} from "../../../shared/src/index.ts";
import { busyUntil, el, reconcile, setText, showText } from "./dom.ts";
import { formText } from "./form.ts";
import { plural } from "./plural.ts";
import "./quota.ts";
import { type RunnerCommand, runCommand } from "./runner-command.ts";

/** What an agent's sections on the card and in Details show (the hub's {t:"runner"} frame). */
export interface AgentCardView {
	agent: AgentView;
	runner: RunnerId;
	runnerName: string;
	online: boolean;
	/** This browser may command the runner (paired with it, and it is online). */
	commands: boolean;
}

/** A code is checked by claude: give it time beyond the default ack wait. */
const CODE_TIMEOUT_MS = 90_000;
/** The runner may wait for an old flow to end, then for claude to print its URL. */
const START_TIMEOUT_MS = 70_000;

/** 「Logged in · max · until 1/6 22:19」 and the like (FOX-105). */
function loginText(c: RunnerClaude | undefined, online: boolean): string {
	const until = (ms: number) => dateTimeText(new Date(ms).toISOString());
	let text: string;
	if (c?.loggedIn === undefined) return "Login unknown";
	if (!c.loggedIn) text = "Not logged in";
	else if (c.expiresAt !== undefined && c.expiresAt <= Date.now())
		text = `Login expired ${until(c.expiresAt)}`;
	else
		text = [
			"Logged in",
			c.plan,
			c.email,
			c.expiresAt !== undefined && `until ${until(c.expiresAt)}`,
		]
			.filter(Boolean)
			.join(" · ");
	return online ? text : `${text} (last known)`;
}

/**
 * <fox-agent-card>: one agent of a runner, a `section.runner-agent` on its
 * runner's card (FOX-177), in two rows (FOX-303): its kind, id and quota
 * windows, then its claude login (account email included) with 「Log in」 / 「Log in again」 (asking first while work runs
 * on it) and the login flow (the URL the runner sent, a code box, Cancel,
 * why it failed; a Grok agent's has the code to confirm on that page
 * instead of the box, FOX-175); a Grok agent
 * whose quota was refused also shows when it is tried again. What it
 * takes is set in `<fox-ability-matrix>`, the rest in `<fox-agent-details>`
 * (FOX-224).
 *
 * `<fox-runner-card>` sets `view` and `command`; the section fires
 * `fox-runner-error` for a command's error (no text once one works). Built once
 * and updated in place: the code box keeps what is typed.
 */
export class FoxAgentCard extends HTMLElement {
	#view?: AgentCardView;
	command?: RunnerCommand;
	#built = false;
	/** The URL of the login this page started, while it runs. */
	#url = "";
	#confirming = false;
	readonly #section = el("section.runner-agent");
	readonly #title = el("strong");
	readonly #auth = el("span.agent-login");
	readonly #quota = el("fox-quota");
	readonly #usedUp = el("p.sub.bad");
	readonly #login = el("button.login.small");
	readonly #loginSlot = el("div.login-slot");
	readonly #confirm = el("div.login-confirm");
	readonly #confirmText = el("span");
	readonly #flow = el("div.login-flow");
	readonly #urlLink = el("a.login-url", {
		target: "_blank",
		rel: "noopener noreferrer",
	});
	readonly #flowText = el("span");
	readonly #codeForm = el("fox-form");
	/** The code its page asks to confirm (a Grok agent's login). */
	readonly #codeText = el("strong.login-code");
	readonly #codeLine = el("p", {}, "Code: ", this.#codeText);
	readonly #codeBox = el("input", {
		name: "code",
		required: true,
		autocomplete: "off",
		"data-missing": "Paste the code from the login page",
	});
	readonly #loginError = el("p.login-error.bad");

	set view(v: AgentCardView) {
		this.#view = v;
		this.#render();
	}
	get agent(): string {
		return this.#view?.agent.id ?? "";
	}

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.#login.onclick = () => {
			if ((this.#view?.agent.claude.working ?? 0) > 0) {
				this.#confirming = true;
				this.#render();
			} else void this.#start(this.#login);
		};
		const yes = el("button.small.primary", {}, "Log in anyway");
		yes.onclick = () => void this.#start(yes);
		const no = el("button.small", {}, "Cancel");
		no.onclick = () => {
			this.#confirming = false;
			this.#render();
		};
		this.#confirm.append(this.#confirmText, " ", yes, no);
		this.#codeForm.append(
			el(
				"div.wt-row",
				{},
				el("fox-field", { label: "Code " }, this.#codeBox),
				el("button.primary", { type: "submit" }, "Submit code"),
			),
		);
		this.#codeForm.submit = (d) => this.#sendCode(formText(d, "code"));
		const cancel = el("button.small", {}, "Cancel");
		cancel.onclick = () =>
			void busyUntil(
				cancel,
				this.#run({ action: "cancel" }).then((r) => {
					if (r) this.#url = "";
				}),
			);
		this.#flow.append(
			el("p.sub", {}, this.#flowText, this.#urlLink),
			this.#codeLine,
			this.#codeForm,
			cancel,
		);
		this.#section.append(
			el("div.agent-head", {}, this.#title, this.#quota),
			el("div.runner-claude", {}, this.#auth, " ", this.#login),
			this.#usedUp,
			this.#loginSlot,
			this.#loginError,
		);
		this.replaceChildren(this.#section);
		this.#render();
	}

	#run(body: RunnerLogin, timeoutMs?: number): Promise<unknown> {
		const cmd = this.command;
		return runCommand(this, () =>
			cmd
				? cmd("runner.login", { ...body, agent: this.agent }, timeoutMs)
				: Promise.reject(new Error("Pair this browser with the runner first")),
		);
	}

	async #start(button: HTMLButtonElement) {
		const r = (await busyUntil(
			button,
			this.#run({ action: "start" }, START_TIMEOUT_MS),
		)) as { url?: unknown; code?: unknown } | undefined;
		if (r) {
			this.#url = typeof r.url === "string" ? r.url : "";
			setText(this.#codeText, typeof r.code === "string" ? r.code : "");
			this.#codeBox.value = "";
		}
		this.#confirming = false;
		this.#render();
	}

	async #sendCode(code: string) {
		// Refused or not, claude's flow has ended; why shows as its loginError.
		if (await this.#run({ action: "code", code }, CODE_TIMEOUT_MS))
			this.#url = "";
		this.#render();
	}

	#render() {
		const v = this.#view;
		if (!this.#built || !v) return;
		const a = v.agent;
		const c = a.claude;
		const grok = a.kind === "grok";
		this.#section.dataset.agent = a.id;
		setText(this.#title, `${a.kind} · ${a.id}`);
		setText(this.#auth, loginText(c, v.online));
		const expired = c.expiresAt !== undefined && c.expiresAt <= Date.now();
		this.#auth.classList.toggle("bad", c.loggedIn === false || expired);
		this.#quota.windows = v.online ? a.quota?.windows : undefined;
		const usedUntil = grok ? rejectedUntil(a.quota) : undefined;
		showText(
			this.#usedUp,
			usedUntil ? `Quota used up, retry at ${resetText(usedUntil)}` : "",
		);
		const running = v.online && c.login === true;
		// The flow ended at the runner (done, refused, cancelled, timed out).
		if (!running) this.#url = "";
		setText(this.#login, c.loggedIn && !expired ? "Log in again" : "Log in");
		this.#login.disabled =
			!v.online || !v.commands || running || this.#login.ariaBusy === "true";
		this.#login.title = !v.online
			? `${v.runnerName} is offline`
			: v.commands
				? ""
				: "Pair this browser with this runner first";
		reconcile(this.#loginSlot, [
			this.#confirming && !running && this.#confirm,
			running && this.#flow,
		]);
		setText(
			this.#confirmText,
			`${plural(c.working ?? 0, "job")} running on ${v.runnerName}. A new login does not stop them; log in anyway?`,
		);
		this.#urlLink.href = this.#url;
		setText(
			this.#urlLink,
			this.#url || "(started from another page: cancel and log in again here)",
		);
		setText(
			this.#flowText,
			grok
				? "Open this link, sign in and confirm that it shows this code: "
				: "Open this link, sign in and authorize, then paste the code it shows: ",
		);
		this.#codeForm.hidden = grok;
		this.#codeLine.hidden = !grok || !this.#url;
		showText(this.#loginError, running ? "" : (c.loginError ?? ""));
	}
}

customElements.define("fox-agent-card", FoxAgentCard);

declare global {
	interface HTMLElementTagNameMap {
		"fox-agent-card": FoxAgentCard;
	}
}
