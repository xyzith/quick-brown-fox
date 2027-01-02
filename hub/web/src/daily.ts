import {
	DAILY_FLAKY_DAYS,
	type DailyPart,
	type DailyRecord,
	type DailyReport,
	type DailySettings,
	type DeviceConn,
	dailyFlakyCounts,
	dailyPlannable,
	dailyPrompt,
	dailyReport,
	dateTimeText,
	durationText,
	type Repo,
	type RunnerId,
	type SigningKey,
	type TicketRow,
	ticketRef,
} from "../../../shared/src/index.ts";
import { type Api, api } from "./api.ts";
import { cloudMark } from "./cloud-mark.ts";
import { BusyKeys, el, reconcile, showText } from "./dom.ts";
import { formText } from "./form.ts";
import { repoCwd } from "./repos.ts";
import { sessionHref, ticketHref } from "./router.ts";
import {
	fillSettingRunner,
	runnerLabel,
	type SettingRunner,
} from "./runner-select.ts";
import { startPlanner } from "./start-planner.ts";
import { ToastFeed } from "./toast-feed.ts";
import "./test-places.ts";
import "./weekly.ts";

/** "每天 03:30（hub 當地時間）在 Lab 跑", or that it is off. */
const settingsText = (
	s: DailySettings | null,
	name: (id: RunnerId) => string,
) =>
	s
		? `Daily at ${s.time} (hub local time) on ${name(s.runner)}`
		: "Not set: it does not run";

/** "unit 40 通過 · 0 失敗" */
const counts = (kind: string, p: DailyPart) =>
	el(
		`span.daily-part${p.ok && !p.fail ? ".good" : ".bad"}`,
		{},
		`${kind} ${p.pass} passed · ${p.fail} failed${p.timedOut ? " (timed out)" : ""}`,
	);

const STATE_TEXT: Record<DailyReport["state"], string> = {
	passed: "All passed",
	failed: "Failed",
	"not-run": "Did not run",
};

/** Why a suite failed or did not run: its tails, one <pre> each. */
const reasonsOf = (reasons: string[]) =>
	reasons.filter(Boolean).map((t) => el("pre.daily-reason", {}, t));

/** A failed record's tests: one group per ticket, the untagged ones, then why suites failed unnamed. */
const failuresOf = (
	report: Extract<DailyReport, { state: "failed" }>,
	titles: Map<number, string>,
) => [
	...report.tickets.map((t) =>
		el(
			"div.daily-ticket",
			{},
			el("a", { href: `#/tickets/FOX-${t.id}` }, `FOX-${t.id}`),
			" ",
			el("span.daily-ticket-title", {}, titles.get(t.id) ?? ""),
			" ",
			el("span.daily-criteria", {}, t.criteria.join(", ")),
		),
	),
	report.untagged.length > 0 &&
		el(
			"div.daily-untagged",
			{},
			el("span.sub", {}, "No ticket:"),
			el(
				"ul",
				{},
				...report.untagged.map((u) =>
					el("li", {}, el("span.daily-suite", {}, u.suite), " ", u.name),
				),
			),
		),
	...reasonsOf(report.reasons),
];

/** "1 flaky": e2e files that passed only when run again (FOX-284). */
const flakyMark = ({ e2e }: DailyRecord) =>
	e2e.flaky && el("span.daily-flaky", {}, `${e2e.flaky.length} flaky`);

/** A titled list in an opened status row. */
const factList = (title: string, items: string[]) =>
	items.length > 0 &&
	el(
		"div.daily-facts",
		{},
		el("span.sub", {}, title),
		el("ul", {}, ...items.map((text) => el("li", {}, text))),
	);

/** How many of a run's slowest e2e files are listed. */
const SLOWEST = 10;

/**
 * What the repo's e2e script said about its files (FOX-284): the newest
 * record's flaky ones and times, and how often each was flaky lately in
 * `records`, the repo's. A part the script printed nothing for is left out.
 */
function e2eFacts({ e2e }: DailyRecord, records: DailyRecord[]) {
	const times = e2e.times ?? [];
	const total = times.reduce((sum, t) => sum + t.seconds, 0);
	return [
		factList(
			"Flaky (passed when run again):",
			(e2e.flaky ?? []).map((f) => `${f.file}: ${f.first}`),
		),
		factList(
			`Times flaky in the last ${DAILY_FLAKY_DAYS} days:`,
			dailyFlakyCounts(records, Date.now()).map((f) => `${f.file}: ${f.count}`),
		),
		times.length > 0 &&
			el("p.daily-total", {}, `E2E total time: ${durationText(total * 1000)}`),
		factList(
			"Slowest e2e files:",
			times
				.toSorted((a, b) => b.seconds - a.seconds)
				.slice(0, SLOWEST)
				.map((t) => `${t.file} ${t.seconds.toFixed(1)} s`),
		),
	];
}

/**
 * <fox-daily>: the Tests tab. On top `<fox-test-places>`: where each repo's
 * tests run, with its cloud switch. Then the daily test (FOX-70): the
 * settings (which runner, what time, the hub's local time) in a <fox-form>.
 * Then (FOX-171) one status row
 * per repo with records: its newest record's time and All passed /
 * Failed / Did not run (`dailyReport`); a row opens to the failures
 * grouped by ticket (linked, with its title from /admin/api/tickets, and
 * the failed criteria), the untagged failures with their suite, or why it
 * did not run, then its e2e script's flaky files and times (`e2eFacts`,
 * FOX-284; the closed row says how many were flaky), then Make draft
 * (FOX-245): a planner on that repo with the failure in its first message;
 * the row links to its chat, then to the ticket it drafted. `FoxApp` sets
 * `conn` and `repos`. Below them the daily full test's records from
 * /admin/api/daily, newest first: date and time, repo, runner,
 * commit (8), unit and e2e passed / failed, how many were skipped, the
 * failed tests' names and each suite's output tail (folded). The page
 * calls `load()` when the tab shows; records are keyed by id (they never
 * change), so an open tail stays open across reloads.
 */
export class FoxDaily extends HTMLElement {
	conn!: DeviceConn;
	/** This device's key: the weekly check's settings are signed with it (FOX-261). */
	key?: SigningKey;
	repos: readonly Repo[] = [];
	readonly #api: Api = api("/admin/api/daily");
	readonly #ticketsApi: Api = api("/admin/api/tickets");
	#built = false;
	#settings: DailySettings | null = null;
	/** What #fill last put in the boxes (undefined: never filled). */
	#shown?: { runner: RunnerId; time: string };
	/** Errors and form problems (FOX-86). */
	readonly #toasts = new ToastFeed(this);
	readonly #busy = new BusyKeys();
	readonly #places = el("fox-test-places");
	readonly #weekly = el("fox-weekly");
	#loads = 0;
	#runners: SettingRunner[] = [];
	readonly #runner = el("select", {
		name: "runner",
		required: true,
		"aria-label": "Runner",
	});
	readonly #time = el("input", {
		type: "time",
		name: "time",
		required: true,
		"aria-label": "Time",
	});
	readonly #status = el("p.sub.daily-settings");
	readonly #repos = el("div.daily-repos");
	/** Each repo's status row, so one left open stays open across loads. */
	#repoRows = new Map<string, HTMLDetailsElement>();
	readonly #list = el("ul.daily-list");
	readonly #none = el("p.sub", {}, "No runs yet");
	readonly #rows = new Map<number, HTMLElement>();

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.classList.add("pane", "new", "daily");
		const form = el(
			"fox-form",
			{},
			el(
				"div.wt-row",
				{},
				el("fox-field", { label: "Runner " }, this.#runner),
				el("fox-field", { label: "Time " }, this.#time),
				el("button.primary", { type: "submit" }, "Save"),
			),
		);
		form.submit = (d) =>
			this.#api<{ settings: DailySettings }>("PUT", "", {
				runner: formText(d, "runner"),
				time: formText(d, "time"),
			})
				.then((r) => {
					this.#toasts.error("");
					this.#fill(r.settings);
					void this.#places.load();
				})
				.catch((e: Error) => {
					this.#toasts.error(e.message);
				});
		this.replaceChildren(
			el("h2", {}, "Tests"),
			el(
				"p.sub",
				{},
				"Where each repo's tests would run now. With Claude cloud on, its daily test and its tickets' e2e tests run in the Claude cloud, sent by the first online runner with a cloud task, even when a runner is free; unit tests of tickets always run on the runners. The cloud task is DAILY_CLOUD_URL and DAILY_CLOUD_TOKEN in a runner's env file.",
			),
			this.#places,
			el(
				"div.tab-cols",
				{},
				el(
					"div.tab-col",
					{},
					el("h3", {}, "Daily test"),
					el(
						"p.sub",
						{},
						"Every day at the chosen time (the hub's local time) the chosen runner runs the full unit and e2e tests on the latest commit of main. If that runner is offline at that time, nothing runs until the same time the next day; nothing runs either when main has not changed. A repo that runs in the Claude cloud (the table above) is sent there instead, whichever runner is chosen.",
					),
					this.#status,
					form,
					this.#repos,
					el("h3", {}, "Runs"),
					this.#list,
					this.#none,
				),
				this.#weekly,
			),
			this.#toasts.toast,
		);
		this.#render();
	}

	/** A runner or a repo changed: the open tab's table is read again. */
	statusChanged() {
		if (this.isConnected) void this.#places.load();
	}

	async load() {
		Object.assign(this.#places, { conn: this.conn, toasts: this.#toasts });
		void this.#places.load();
		const n = ++this.#loads;
		try {
			const [r, t] = await Promise.all([
				this.#api<{
					settings: DailySettings | null;
					records: DailyRecord[];
					runners?: SettingRunner[];
				}>("GET"),
				this.#ticketsApi<{ tickets: TicketRow[] }>("GET"),
			]);
			if (n !== this.#loads) return;
			// Before the choices: they keep the saved runner even if revoked (FOX-126).
			this.#settings = r.settings;
			this.#runners = r.runners ?? [];
			fillSettingRunner(this.#runner, this.#runners, r.settings?.runner);
			this.#fill(r.settings);
			this.#records(r.records);
			this.#repoReport(
				r.records,
				new Map(t.tickets.map((x) => [x.id, x.title])),
			);
			this.#toasts.error("");
		} catch (e) {
			if (n !== this.#loads) return;
			this.#toasts.error((e as Error).message);
		}
		this.#render();
		const { key, repos } = this;
		Object.assign(this.#weekly, {
			key,
			repos,
			runners: this.#runners,
			toasts: this.#toasts,
		});
		await this.#weekly.load();
	}

	/** The hub's settings; a box the owner changed keeps what is typed. */
	#fill(s: DailySettings | null) {
		this.#settings = s;
		const shown = this.#shown;
		const next = {
			runner: s?.runner ?? this.#runners.find((r) => !r.revoked)?.id ?? "",
			time: s?.time ?? "",
		};
		// Only a box still holding what was last put there follows the hub.
		if (!shown || this.#runner.value === shown.runner)
			this.#runner.value = next.runner;
		if (!shown || this.#time.value === shown.time) this.#time.value = next.time;
		this.#shown = next;
		this.#render();
	}

	#records(list: DailyRecord[]) {
		const ids = new Set(list.map((r) => r.id));
		for (const id of this.#rows.keys()) if (!ids.has(id)) this.#rows.delete(id);
		reconcile(
			this.#list,
			list.map((r) => {
				let li = this.#rows.get(r.id);
				if (!li) {
					li = this.#row(r);
					this.#rows.set(r.id, li);
				}
				return li;
			}),
		);
		this.#none.hidden = list.length > 0;
	}

	/** The status rows: each repo's newest record (the list is newest first), by name. */
	#repoReport(list: DailyRecord[], titles: Map<number, string>) {
		const byRepo = Map.groupBy(list, (r) => r.repo);
		const rows = new Map<string, HTMLDetailsElement>();
		for (const repo of [...byRepo.keys()].sort()) {
			const row = this.#repoRow(byRepo.get(repo) as DailyRecord[], titles);
			row.open = this.#repoRows.get(repo)?.open ?? false;
			rows.set(repo, row);
		}
		this.#repoRows = rows;
		this.#repos.replaceChildren(...rows.values());
	}

	/** `records`: the repo's, newest first. */
	#repoRow(
		records: DailyRecord[],
		titles: Map<number, string>,
	): HTMLDetailsElement {
		const [r] = records;
		const report = dailyReport(r);
		const body =
			report.state === "passed"
				? [el("p.sub", {}, "Every test passed.")]
				: report.state === "not-run"
					? reasonsOf(report.reasons)
					: failuresOf(report, titles);
		return el(
			`details.daily-repo.${report.state}`,
			{},
			el(
				"summary",
				{},
				el("span.daily-repo-name", {}, r.repo),
				" ",
				el("span.daily-repo-at", {}, dateTimeText(r.at)),
				" ",
				el("span.daily-repo-state", {}, STATE_TEXT[report.state]),
				" ",
				flakyMark(r),
				" ",
				r.cloud && cloudMark(r.cloud),
			),
			...body,
			...e2eFacts(r, records),
			dailyPlannable(r) && el("div.daily-plan", {}, this.#planOf(r)),
		);
	}

	/** Make draft, or where it led: the planner's chat, then its ticket (FOX-245). */
	#planOf(r: DailyRecord): HTMLElement {
		const { plan } = r;
		if (plan?.ticket !== undefined)
			return el(
				"a.link",
				{ href: ticketHref(plan.ticket) },
				`Became ${ticketRef(plan.ticket)}`,
			);
		if (plan && !plan.closed)
			return el(
				"a.link",
				{ href: sessionHref(plan.session) },
				"Planning (open the chat)",
			);
		const key = String(r.id);
		const b = el("button", { type: "button" }, "Make draft");
		b.onclick = () => {
			// Not `error`: another row's draft reloads the tab, which clears that.
			this.#toasts.failure("");
			this.#busy
				.run(key, b, this.#makeDraft(r))
				.catch((e: Error) => this.#toasts.failure(e.message));
		};
		return this.#busy.mark(key, b);
	}

	/** A planner on the record's repo, recorded on it; the row then links to its chat (FOX-295). */
	async #makeDraft(r: DailyRecord) {
		await startPlanner(
			this.conn,
			{
				cwd: repoCwd(r.repo, this.repos),
				prompt: dailyPrompt(r, runnerLabel(this.#runners, r.runner)),
				title: `Daily tests: ${r.repo}`,
			},
			"the daily test",
			(session) => this.#api("POST", `/${r.id}/plan`, { session }),
		);
		await this.load();
	}

	#row(r: DailyRecord): HTMLElement {
		// Not run there (FOX-149): no commit, no counts, not a failure.
		if (r.skipped)
			return el(
				"li.daily-row.not-run",
				{ "data-id": String(r.id) },
				el(
					"div.daily-head",
					{},
					el("span.daily-at", {}, dateTimeText(r.at)),
					" ",
					el("span.daily-row-repo", {}, r.repo),
					" ",
					el("span.daily-runner", {}, runnerLabel(this.#runners, r.runner)),
					" ",
					el("span.daily-skipped.sub", {}, r.skipped),
				),
			);
		const skipped = r.unit.skip + r.e2e.skip;
		const failed = [...r.unit.failed, ...r.e2e.failed];
		const tail = (kind: string, p: DailyPart) =>
			p.tail &&
			el(
				"details.daily-tail",
				{},
				el("summary", {}, `${kind} output (tail)`),
				el("pre", {}, p.tail),
			);
		const bad = !r.unit.ok || !r.e2e.ok || failed.length > 0;
		return el(
			`li.daily-row${bad ? ".failed" : ""}`,
			{ "data-id": String(r.id) },
			el(
				"div.daily-head",
				{},
				el("span.daily-at", {}, dateTimeText(r.at)),
				" ",
				el("span.daily-row-repo", {}, r.repo),
				" ",
				el("span.daily-runner", {}, runnerLabel(this.#runners, r.runner)),
				" ",
				r.cloud && cloudMark(r.cloud),
				r.cloud && " ",
				el("code.daily-commit", { title: r.commit }, r.commit.slice(0, 8)),
				" ",
				counts("unit", r.unit),
				" ",
				counts("e2e", r.e2e),
				r.e2e.flaky && " ",
				flakyMark(r),
				skipped > 0 && " ",
				skipped > 0 && el("span.daily-skip", {}, `${skipped} skipped`),
			),
			failed.length > 0 &&
				el(
					"div.daily-failed",
					{},
					el("span.sub", {}, "Failed tests: "),
					el("ul", {}, ...failed.map((name) => el("li", {}, name))),
				),
			bad && tail("unit", r.unit),
			bad && tail("e2e", r.e2e),
		);
	}

	#render() {
		if (!this.#built) return;
		showText(
			this.#status,
			settingsText(this.#settings, (id) => runnerLabel(this.#runners, id)),
		);
	}
}

customElements.define("fox-daily", FoxDaily);

declare global {
	interface HTMLElementTagNameMap {
		"fox-daily": FoxDaily;
	}
}
