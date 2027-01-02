import {
	askReportPrompt,
	MAX_TEXT,
	type ReportList,
	reportAgent,
} from "../../../shared/src/index.ts";
import { type Api, api } from "./api.ts";
import { backButton } from "./back-button.ts";
import { copyCodeOnClick } from "./code-copy.ts";
import type { BrowserConn } from "./conn.ts";
import { el, setText } from "./dom.ts";
import { formText } from "./form.ts";
import { renderMarkdown } from "./markdown.ts";
import {
	navigate,
	type ReportsRoute,
	reportHref,
	reportsListHref,
} from "./router.ts";
import { emit } from "./ticket-util.ts";
import { ToastFeed } from "./toast-feed.ts";

/** The session list shows two lines at most, and the command takes 300 characters. */
const MAX_TITLE = 200;
/**
 * No working folder: the runner gives the chat an empty one. A runner too old
 * to know `report` refuses this one instead of opening a chat with all tools.
 */
const NO_CWD = "/dev/null";

interface OpenReport {
	source: string;
	name: string;
	text?: string;
}

const row = (source: string, name: string) =>
	el(
		"a.runner-card.repo-card",
		{ href: reportHref(source, name) },
		el("strong", {}, name),
		" ",
		el("span.sub", {}, source),
	);

/**
 * <fox-reports>: the Reports tab. `#/reports` goes on to the newest report,
 * `#/reports/list` lists them under the fixed pages, `#/reports/<source>/<name>`
 * shows one, with Ask: a chat (`fox-open-session`) about its full text.
 * The page sets `conn` and calls `show(route)`.
 */
export class FoxReports extends HTMLElement {
	conn!: BrowserConn;
	readonly #api: Api = api("/admin/api/reports");
	#built = false;
	#route: ReportsRoute = { tab: "reports" };
	#open?: OpenReport;
	/** Loads begun: only the newest one's answer is shown. */
	#asked = 0;
	readonly #toasts = new ToastFeed(this);

	readonly #pages = el("div.runner-cards.card-grid");
	readonly #reports = el("div.runner-cards.card-grid");
	readonly #empty = el("p.sub", { hidden: true }, "No reports yet");
	readonly #listPane = el(
		"div.report-list",
		{ hidden: true },
		el("h2", {}, "Reports"),
		this.#pages,
		this.#empty,
		this.#reports,
	);

	readonly #name = el("h2");
	readonly #source = el("span.sub");
	readonly #ask = el("button.primary", { type: "button" }, "Ask");
	readonly #question = el("textarea", {
		name: "question",
		required: true,
		rows: "3",
	});
	readonly #form = el(
		"fox-form",
		{ hidden: true },
		el("fox-field", { label: "Question", required: true }, this.#question),
		el("button.primary", { type: "submit" }, "Send"),
	);
	readonly #body = el("div.md");
	readonly #reportPane = el(
		"div",
		{ hidden: true },
		el(
			"div.report-bar",
			{},
			el(
				"div.report-head",
				{},
				backButton(() => navigate(reportsListHref)),
				this.#name,
				this.#source,
				this.#ask,
			),
			this.#form,
		),
		this.#body,
	);

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.classList.add("pane", "new");
		this.#ask.onclick = () => {
			this.#form.hidden = !this.#form.hidden;
			if (!this.#form.hidden) this.#question.focus();
		};
		this.#form.submit = (d) => this.#send(formText(d, "question"));
		copyCodeOnClick(this, this.#toasts);
		this.replaceChildren(this.#listPane, this.#reportPane, this.#toasts.toast);
	}

	show(route: ReportsRoute) {
		this.#route = route;
		this.#toasts.error("");
		void this.load();
	}

	/** Reads the folder again for what the route names. */
	async load() {
		const asked = ++this.#asked;
		const { source, name } = this.#route;
		const report = source !== undefined && name !== undefined;
		if (report) this.#openReport(source, name);
		this.#listPane.hidden = !this.#route.list;
		this.#reportPane.hidden = !report;
		try {
			if (report) {
				const { text } = await this.#api<{ text: string }>(
					"GET",
					`/${encodeURIComponent(source)}/${encodeURIComponent(name)}`,
				);
				if (asked !== this.#asked) return;
				this.#showText(text);
			} else {
				const list = await this.#api<ReportList>("GET", "");
				if (asked !== this.#asked || !this.isConnected) return;
				const newest = list.reports[0];
				if (newest && !this.#route.list)
					navigate(reportHref(newest.source, newest.date), true);
				else this.#showList(list);
			}
			this.#toasts.failure("");
		} catch (e) {
			if (asked === this.#asked) this.#toasts.failure((e as Error).message);
		}
	}

	#openReport(source: string, name: string) {
		if (this.#open?.source === source && this.#open.name === name) return;
		this.#open = { source, name };
		setText(this.#name, name);
		setText(this.#source, source);
		this.#body.replaceChildren();
		this.#ask.disabled = true;
		this.#closeForm();
	}

	#showText(text: string) {
		if (!this.#open || this.#open.text === text) return;
		this.#open.text = text;
		this.#ask.disabled = false;
		this.#body.replaceChildren(...renderMarkdown(text));
	}

	#showList({ reports, pages }: ReportList) {
		this.#pages.replaceChildren(...pages.map((p) => row(p.source, p.name)));
		this.#pages.hidden = !pages.length;
		this.#reports.replaceChildren(...reports.map((r) => row(r.source, r.date)));
		this.#empty.hidden = reports.length > 0;
		this.#listPane.hidden = false;
	}

	#closeForm() {
		this.#question.value = "";
		this.#form.hidden = true;
	}

	/** None found: the runner a new chat goes to answers why it cannot. */
	#agent() {
		const { conn } = this;
		const first = conn.chatRunner();
		const ids = [...(first ? [first] : []), ...conn.order];
		return reportAgent(
			ids
				.filter((id) => conn.usable(id))
				.flatMap((id) => conn.runner(id) ?? []),
		);
	}

	async #send(question: string) {
		const open = this.#open;
		if (open?.text === undefined) return;
		const { source, name, text } = open;
		try {
			const prompt = askReportPrompt({ source, name, text }, question);
			if (prompt.length > MAX_TEXT)
				throw new Error(
					`Too long for one message: the report and the question are ${prompt.length} characters, at most ${MAX_TEXT}`,
				);
			const ref = this.#agent();
			const { sessionId } = await this.conn.request<
				{ sessionId: string },
				"session.create"
			>(
				"session.create",
				{
					cwd: NO_CWD,
					prompt,
					report: true,
					title: `Ask: ${name} · ${source}`.slice(0, MAX_TITLE),
					...ref,
				},
				ref?.runner,
			);
			this.#toasts.error("");
			if (this.#open?.source === source && this.#open.name === name)
				this.#closeForm();
			emit(this, "fox-open-session", sessionId);
		} catch (e) {
			this.#toasts.error((e as Error).message);
		}
	}
}

customElements.define("fox-reports", FoxReports);

declare global {
	interface HTMLElementTagNameMap {
		"fox-reports": FoxReports;
	}
}
