import {
	CONCEPT_STALE,
	type Concept,
	type ConceptAt,
	type ConceptRef,
	type ConceptSummary,
	type ConceptVersion,
	dateTimeText,
	discussConceptPrompt,
	discussIdeaPrompt,
	MAX_CONCEPT_TITLE,
	MAX_PLAN_FOCUS,
	planConceptPrompt,
	type Repo,
	type RunnerId,
	type Ticket,
	ticketRef,
} from "../../../shared/src/index.ts";
import { type Api, api } from "./api.ts";
import { backButton } from "./back-button.ts";
import "./concept-goals.ts";
import { versionItem } from "./concept-refs.ts";
import "./confirm.ts";
import type { BrowserConn } from "./conn.ts";
import { answer, busyUntil, el, reconcile, setText } from "./dom.ts";
import "./field.ts";
import { copyCodeOnClick } from "./code-copy.ts";
import { formText } from "./form.ts";
import { renderMarkdown } from "./markdown.ts";
import { oneAtATime } from "./one-at-a-time.ts";
import {
	createRepo,
	LS,
	lastRepo,
	newRepoFields,
	newRepoSettings,
	noReposNote,
	rememberConceptRepo,
	rememberRepo,
	repoCwd,
	repoOptionEls,
} from "./repos.ts";
import {
	conceptHref,
	navigate,
	routeHash,
	sessionHref,
	ticketHref,
} from "./router.ts";
import { emit, statusTag } from "./ticket-util.ts";
import { ToastFeed } from "./toast-feed.ts";

const LIST = routeHash({ tab: "concepts" });
/** The Repo select's value for 「New repo…」 (FOX-182): no repo name starts with "+". */
const NEW_REPO = "+new";

/** A form's Title and Text boxes. */
function conceptBoxes() {
	const title = el("input", {
		name: "title",
		required: true,
		maxlength: String(MAX_CONCEPT_TITLE),
	});
	// No maxlength: it would cut a long paste without a word; the hub refuses it.
	const text = el("textarea", {
		name: "text",
		required: true,
		rows: "16",
		placeholder: "Markdown",
	});
	const fields = [
		el("fox-field", { label: "Title", required: true }, title),
		el("fox-field", { label: "Text", required: true }, text),
	];
	return { title, text, fields };
}

/** A concept's open edit (`rev` = the version it is of) and unsent boxes. */
interface ConceptDraft {
	rev?: number;
	title: string;
	text: string;
	message: string;
	focus: string;
}

const submitButton = (label: string) =>
	el("button.primary", { type: "submit" }, label);

/**
 * <fox-concepts>: the Concepts tab (FOX-138). `#/concepts` lists the owner's
 * rough ideas (title, updated time) with 「New concept」 (a chat about an
 * idea, which records the first version and its goals, FOX-215);
 * `#/concepts/<id>` shows one as markdown with its goals, refs, the tickets linked
 * to it, Edit, Discuss, Archive / Unarchive, Delete and 「Start planning」 on
 * a repo, whose planner's drafts link to it; archived ones are in the list's
 * closed 「Archived (N)」 section. 「Earlier versions」 opens to the texts each
 * save replaced (FOX-235). A session it starts opens in the Chat tab
 * (`fox-open-session`). An open edit form keeps the version it was opened on,
 * so a save over a newer one is refused; what is typed stays. The page sets
 * `conn` (whose `{t:"concepts"}` and ticket hints reload what shows) and
 * `repos`, and calls `show(id?)` for the route.
 */
export class FoxConcepts extends HTMLElement {
	#conn!: BrowserConn;
	readonly #api: Api = api("/admin/api/concepts");
	#built = false;
	#repos: readonly Repo[] = [];
	#list: ConceptSummary[] = [];
	/** The concept the address names; undefined = the list. */
	#open?: number;
	/** The concept the detail pane (its open forms too) is about. */
	#held?: number;
	#concept?: Concept;
	/** The tickets linked to it. */
	#linked: Ticket[] = [];
	#missing = false;
	/** The version the open edit form was filled from. */
	#editing?: number;
	/** What was typed and not sent, by concept: back when it is opened again. */
	readonly #drafts = new Map<number, ConceptDraft>();
	/** The text the body shows now. */
	#drawn?: string;
	/** Loads begun, and the oldest one whose answer may still be shown. */
	#asked = 0;
	#oldest = 0;
	readonly #toasts = new ToastFeed(this);
	readonly #rows = new Map<number, HTMLAnchorElement>();

	readonly #pane = el("div");
	readonly #listPane = el("div.concept-pane");
	readonly #rowList = el("div.runner-cards.card-grid");
	readonly #archivedCount = el("summary");
	readonly #archivedList = el("div.runner-cards.card-grid");
	readonly #archive = el(
		"details.concept-fold",
		{ hidden: true },
		this.#archivedCount,
		this.#archivedList,
	);
	readonly #empty = el("p.sub", { hidden: true }, "No concepts yet");
	readonly #idea = el("fox-form", { hidden: true });

	readonly #detail = el("div.concept-pane");
	readonly #title = el("h2");
	readonly #updated = el("span.sub");
	readonly #archivedMark = el("span.sub", { hidden: true }, "Archived");
	/** 「Archive」, or 「Unarchive」 on an archived concept. */
	readonly #archiveToggle = el("button", { type: "button" });
	readonly #chat = el("a.link", { hidden: true }, "Open chat");
	readonly #body = el("div.md");
	/** The versions before the shown one; asked for only while it is open. */
	#older?: ConceptVersion[];
	readonly #versionRows = new Map<number, HTMLElement>();
	readonly #versionList = el("ul.concept-versions", {
		"aria-label": "Earlier versions",
	});
	readonly #noVersions = el("p.sub", { hidden: true }, "None yet");
	readonly #versions = el(
		"details.concept-fold",
		{},
		el("summary", {}, "Earlier versions"),
		this.#noVersions,
		this.#versionList,
	);
	/** The held concept's; one per concept, so what is typed in it stays. */
	readonly #goalsBox = el("div");
	readonly #goals = new Map<
		number,
		HTMLElementTagNameMap["fox-concept-goals"]
	>();
	readonly #refsBox = el("div");
	readonly #refs = new Map<number, HTMLElementTagNameMap["fox-concept-refs"]>();
	readonly #ticketRows = new Map<number, HTMLElement>();
	readonly #ticketList = el("ul.concept-tickets", { "aria-label": "Tickets" });
	readonly #noTickets = el("p.sub", {}, "No tickets yet");
	readonly #tickets = el(
		"section.concept-part",
		{},
		el("h3", {}, "Tickets"),
		this.#noTickets,
		this.#ticketList,
	);
	/** Everything about the concept but its edit form. */
	readonly #actions = el("div.concept-actions");
	readonly #edit = el("fox-form", { hidden: true });
	readonly #editBoxes = conceptBoxes();
	readonly #newer = el(
		"p.sub",
		{ hidden: true },
		`${CONCEPT_STALE}; the stored version is below`,
	);
	readonly #discuss = el("fox-form", { hidden: true });
	readonly #message = el("textarea", {
		name: "message",
		required: true,
		rows: "4",
	});
	readonly #plan = el("fox-form");
	// No maxlength, as for the text above: its submit refuses more.
	readonly #focus = el("textarea", {
		name: "focus",
		rows: "3",
		placeholder: "Optional",
	});
	readonly #repo = el("select", { name: "repo" });
	readonly #planNote = el("div");
	/** 「New repo…」's Name, Git URL and Path: off (not checked, not sent) unless it is chosen. */
	readonly #newRepo = el(
		"fieldset.new-repo",
		{ hidden: true, disabled: true },
		...newRepoFields(),
	);
	readonly #planStart = submitButton("Start planning");
	readonly #delete = el("fox-confirm", {
		label: "Delete",
		confirm: "Confirm delete",
		cancel: "Cancel",
		variant: "danger",
	});

	/** Where sessions are started, and what says a concept changed. */
	set conn(c: BrowserConn) {
		this.#conn = c;
		c.onConcepts(() => {
			// Not shown: show() loads when it is.
			if (this.isConnected) void this.#reload();
		});
		// One of its tickets may be new, or have moved on.
		c.onTicket(() => {
			if (this.isConnected && this.#open !== undefined) void this.#reload();
		});
	}

	get repos() {
		return this.#repos;
	}
	set repos(r: readonly Repo[]) {
		this.#repos = r;
		this.#fillRepos();
	}

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.classList.add("pane", "new", "concepts");
		this.#buildList();
		this.#buildDetail();
		this.#fillRepos();
		copyCodeOnClick(this, this.#toasts);
		this.replaceChildren(this.#pane, this.#toasts.toast);
		this.#render();
	}

	#buildList() {
		this.#idea.append(
			el(
				"fox-field",
				{ label: "Idea", required: true },
				el("textarea", { name: "idea", required: true, rows: "5" }),
			),
			submitButton("Start discussion"),
		);
		this.#idea.submit = (d) =>
			this.#try(async () => {
				await this.#startDiscussion(discussIdeaPrompt(formText(d, "idea")), {});
				this.#close(this.#idea);
			});
		this.#listPane.append(
			el("h2", {}, "Concepts"),
			el("div.concept-actions", {}, this.#toggle("New concept", this.#idea)),
			this.#idea,
			this.#empty,
			this.#rowList,
			this.#archive,
		);
	}

	#buildDetail() {
		const { title, text, fields } = this.#editBoxes;
		this.#edit.append(
			...fields,
			el(
				"div.concept-actions",
				{},
				submitButton("Save"),
				Object.assign(el("button", { type: "button" }, "Cancel"), {
					onclick: () => {
						this.#toasts.error("");
						this.#stopEdit();
						this.#render();
					},
				}),
			),
		);
		this.#edit.submit = (d) => this.#save(d);
		this.#discuss.append(
			el("fox-field", { label: "Message", required: true }, this.#message),
			submitButton("Start discussion"),
		);
		this.#discuss.submit = (d) =>
			this.#try(async () => {
				const c = await this.#fetch(this.#held);
				await this.#startDiscussion(
					discussConceptPrompt(c, formText(d, "message")),
					{ id: c.id, rev: c.rev },
					`Discuss: ${c.title}`,
				);
				this.#close(this.#discuss);
			});
		this.#plan.append(
			el("fox-field", { label: "What to do this time" }, this.#focus),
			el("fox-field", { label: "Repo" }, this.#repo),
			this.#newRepo,
			this.#planNote,
			this.#planStart,
		);
		this.#repo.onchange = () => {
			if (this.#held !== undefined && this.#repo.value !== NEW_REPO)
				this.#rememberRepo(this.#held, this.#repo.value);
			this.#showNewRepo();
		};
		this.#plan.submit = (d) =>
			this.#try(async () => {
				const repo = formText(d, "repo");
				const focus = formText(d, "focus");
				if (focus.length > MAX_PLAN_FOCUS)
					throw new Error(
						`What to do this time is too long: ${focus.length} characters, at most ${MAX_PLAN_FOCUS}`,
					);
				const c = await this.#fetch(this.#held);
				const planner = {
					title: `Plan: ${c.title}`,
					planner: true,
					planConcept: { id: c.id, rev: c.rev },
				} as const;
				if (repo !== NEW_REPO) {
					this.#rememberRepo(c.id, repo);
					await this.#startSession({
						cwd: repoCwd(repo, this.#repos),
						prompt: planConceptPrompt(c, focus),
						...planner,
					});
				} else {
					// FOX-182: the runner that opens the planner makes the repo.
					const s = newRepoSettings(d);
					const runner = this.#conn.chatRunner();
					if (!runner) throw new Error("No online runner takes new chats");
					await createRepo(this.#conn, s, this.#repos, runner);
					this.#newRepo.replaceChildren(...newRepoFields());
					rememberConceptRepo(LS, c.id, s.name);
					if (this.#held === c.id) this.#fillRepos(false);
					await this.#startSession(
						{
							cwd: s.path,
							prompt: planConceptPrompt(c, focus, true),
							...planner,
						},
						runner,
					);
				}
				if (this.#held === c.id) this.#focus.value = "";
			});
		this.#versions.ontoggle = () => {
			if (this.#versions.open) void this.load();
		};
		this.#archiveToggle.onclick = () => {
			const c = this.#concept;
			if (!c) return;
			void busyUntil(
				this.#archiveToggle,
				this.#try(() => this.#setArchived(c.id, !c.archived)),
			);
		};
		this.#delete.addEventListener("fox-confirm", (e) =>
			answer(
				e,
				this.#try(async () => {
					await this.#api("DELETE", `/${this.#held}`);
					navigate(LIST);
				}),
			),
		);
		this.#actions.append(
			Object.assign(el("button", { type: "button" }, "Edit"), {
				onclick: () => {
					const c = this.#concept;
					if (!c) return;
					title.value = c.title;
					text.value = c.text;
					this.#editing = c.rev;
					this.#render();
					title.focus();
				},
			}),
			this.#toggle("Discuss", this.#discuss),
			this.#archiveToggle,
			this.#delete,
			this.#chat,
		);
		this.#detail.append(
			backButton(() => navigate(LIST)),
			this.#title,
			this.#updated,
			this.#archivedMark,
			this.#actions,
			this.#discuss,
			el(
				"div.tab-cols",
				{},
				el(
					"div.tab-col",
					{},
					this.#edit,
					this.#newer,
					this.#body,
					this.#versions,
				),
				el(
					"div.tab-col",
					{},
					this.#goalsBox,
					this.#refsBox,
					this.#tickets,
					this.#plan,
				),
			),
		);
	}

	/** A button that shows or hides `form`. */
	#toggle(label: string, form: HTMLElement) {
		return Object.assign(el("button", { type: "button" }, label), {
			onclick: () => {
				form.hidden = !form.hidden;
				if (form.hidden) return;
				form.querySelector<HTMLElement>("input, textarea")?.focus();
			},
		});
	}

	/** `form` did its job: emptied and put away. */
	#close(form: HTMLElementTagNameMap["fox-form"]) {
		form.form.reset();
		form.hidden = true;
	}

	/** Puts what was typed on the held concept aside and takes out `id`'s. */
	#swapDraft(id: number) {
		const { title, text } = this.#editBoxes;
		if (this.#held !== undefined)
			this.#drafts.set(this.#held, {
				rev: this.#editing,
				title: title.value,
				text: text.value,
				message: this.#message.value,
				focus: this.#focus.value,
			});
		this.#stopEdit();
		this.#close(this.#discuss);
		const d = this.#drafts.get(id);
		this.#focus.value = d?.focus ?? "";
		if (!d) return;
		this.#editing = d.rev;
		title.value = d.title;
		text.value = d.text;
		this.#message.value = d.message;
	}

	#stopEdit() {
		this.#editing = undefined;
		this.#edit.form.reset();
	}

	/** Runs an action; its failure goes to the toast, what was typed stays. */
	async #try(work: () => Promise<unknown>) {
		try {
			await work();
			this.#toasts.error("");
			return true;
		} catch (e) {
			this.#toasts.error((e as Error).message);
			return false;
		}
	}

	#save(d: FormData) {
		const id = this.#held;
		return this.#try(async () => {
			const { concept } = await this.#api<{ concept: Concept }>(
				"PUT",
				`/${id}`,
				{
					title: formText(d, "title"),
					text: formText(d, "text"),
					rev: this.#editing,
				},
			).catch((e) => {
				// Refused as stale: show the stored version, its hint may have
				// been missed (the socket was down).
				if (e.status === 409) void this.load();
				throw e;
			});
			if (this.#held !== id) return;
			this.#concept = concept;
			this.#stopEdit();
			this.#render();
			// The earlier versions; and one still out may carry the text before.
			void this.load();
		});
	}

	async #setArchived(id: number, archived: boolean) {
		await this.#api("POST", `/${id}/${archived ? "archive" : "unarchive"}`);
		await this.load();
	}

	/** Concept `id` as the hub has it now. */
	async #fetch(id?: number) {
		return (await this.#api<{ concept: Concept }>("GET", `/${id}`)).concept;
	}

	/**
	 * A discussion works on the concept only; its cwd is the runner's to pick.
	 * An idea has no title yet: its session is called by its first message.
	 */
	#startDiscussion(prompt: string, concept: ConceptRef, title?: string) {
		return this.#startSession({ cwd: ".", prompt, concept, title });
	}

	/** `runner`: on that one (signed into the create), else the page's pick. */
	async #startSession(
		s: { cwd: string; prompt: string; title?: string } & (
			| { concept: ConceptRef }
			| { planner: true; planConcept: ConceptAt }
		),
		runner?: RunnerId,
	) {
		const { sessionId } = await this.#conn.request<
			{ sessionId: string },
			"session.create"
		>("session.create", runner ? { ...s, runner } : s, runner);
		emit(this, "fox-open-session", sessionId);
	}

	/** The route: the list, or concept `id`. */
	show(id?: number) {
		this.#open = id;
		// Back on the same concept, its open forms are as they were left.
		if (id !== undefined && id !== this.#held) {
			this.#swapDraft(id);
			this.#held = id;
			this.#concept = undefined;
			this.#linked = [];
			this.#older = undefined;
			this.#versionRows.clear();
			this.#versions.open = false;
			this.#missing = false;
			this.#fillRepos(false);
		} else this.#fillRepos(); // another form may have changed the last repo
		// A Delete asked about one concept must not be confirmed on another.
		this.#delete.reset();
		this.#toasts.error("");
		this.#render();
		void this.load();
	}

	/** At once: an answer still out may be of another concept, or from before a change. */
	load() {
		this.#oldest = this.#asked + 1;
		return this.#load();
	}

	/** For the hub's hints, which may come faster than it answers. */
	readonly #reload = oneAtATime(() => this.#load());

	async #load() {
		const n = ++this.#asked;
		const id = this.#open;
		try {
			if (id === undefined) {
				const r = await this.#api<{ concepts: ConceptSummary[] }>("GET");
				if (n < this.#oldest) return;
				this.#oldest = n;
				this.#list = r.concepts;
				this.#empty.hidden = this.#list.length > 0;
			} else {
				const [concept, { tickets }, older] = await Promise.all([
					this.#fetch(id),
					this.#api<{ tickets: Ticket[] }>("GET", `/${id}/tickets`),
					this.#versions.open
						? this.#api<{ versions: ConceptVersion[] }>(
								"GET",
								`/${id}/versions`,
							)
						: undefined,
				]);
				if (n < this.#oldest) return;
				this.#oldest = n;
				this.#concept = concept;
				this.#linked = tickets;
				if (older) this.#older = older.versions;
			}
			this.#toasts.failure("");
		} catch (e) {
			if (n < this.#oldest) return;
			if (id !== undefined && (e as { status?: number }).status === 404) {
				// Deleted: an open edit form stays, for what was typed in it.
				this.#concept = undefined;
				this.#missing = true;
			} else this.#toasts.failure((e as Error).message);
		}
		this.#render();
	}

	#rememberRepo(id: number, repo: string) {
		rememberRepo(LS, repo, this.#repos);
		rememberConceptRepo(LS, id, repo);
	}

	/**
	 * The Repo select for the held concept: its last repo (every pick is
	 * remembered at once), or still 「New repo…」 if chosen and `keepNew`.
	 */
	#fillRepos(keepNew = true) {
		const fresh = keepNew && this.#repo.value === NEW_REPO;
		this.#repo.replaceChildren(
			...repoOptionEls(lastRepo(LS, this.#repos, this.#held), this.#repos),
			el("option", { value: NEW_REPO, selected: fresh }, "New repo…"),
		);
		this.#planNote.replaceChildren(...noReposNote(this.#repos));
		this.#showNewRepo();
	}

	/** 「New repo…」 chosen: its boxes show and count. */
	#showNewRepo() {
		const off = this.#repo.value !== NEW_REPO;
		this.#newRepo.hidden = off;
		this.#newRepo.disabled = off;
	}

	#render() {
		if (!this.#built) return;
		// Only the shown pane is in the DOM.
		const pane = this.#open === undefined ? this.#listPane : this.#detail;
		if (this.#pane.firstChild !== pane) this.#pane.replaceChildren(pane);
		if (this.#open === undefined) this.#drawList();
		else this.#drawDetail();
	}

	#drawList() {
		const { main = [], archived = [] } = Object.groupBy(this.#list, (c) =>
			c.archived ? "archived" : "main",
		);
		reconcile(
			this.#rowList,
			main.map((c) => this.#row(c)),
		);
		reconcile(
			this.#archivedList,
			archived.map((c) => this.#row(c)),
		);
		setText(this.#archivedCount, `Archived (${archived.length})`);
		this.#archive.hidden = !archived.length;
	}

	#row(c: ConceptSummary) {
		let a = this.#rows.get(c.id);
		if (!a) {
			a = el(
				"a.runner-card.repo-card",
				{ href: conceptHref(c.id) },
				el("strong"),
				el("span.sub"),
			);
			this.#rows.set(c.id, a);
		}
		const [title, updated] = a.children;
		setText(title, c.title);
		setText(updated, dateTimeText(c.updatedAt));
		return a;
	}

	/** Concept `id`'s goals; every change is one request of its own. */
	#goalsOf(id: number) {
		let goals = this.#goals.get(id);
		if (!goals) {
			goals = el("fox-concept-goals");
			goals.send = (method, path, body) =>
				this.#change(id, method, `/goals${path}`, body);
			this.#goals.set(id, goals);
		}
		return goals;
	}

	/** Concept `id`'s refs (FOX-272); their texts are read one at a time. */
	#refsOf(id: number) {
		let refs = this.#refs.get(id);
		if (!refs) {
			refs = el("fox-concept-refs");
			refs.send = (method, path, body) =>
				this.#change(id, method, `/refs${path}`, body);
			refs.read = async <T>(path: string) => {
				// Not #try: a row reads by itself after a refused save, whose error
				// must stay.
				try {
					return await this.#api<T>("GET", `/${id}/refs${path}`);
				} catch (e) {
					this.#toasts.error((e as Error).message);
					return undefined;
				}
			};
			this.#refs.set(id, refs);
		}
		return refs;
	}

	/** One change under concept `id`; resolves to whether it worked. */
	#change(id: number, method: string, path: string, body?: object) {
		return this.#try(async () => {
			const { concept } = await this.#api<{ concept: Concept }>(
				method,
				`/${id}${path}`,
				body,
			).catch((e) => {
				// Refused as stale (a ref): show the stored one, as #save does.
				if (e.status === 409) void this.load();
				throw e;
			});
			if (this.#held !== id) return;
			this.#oldest = this.#asked + 1; // a load still out may carry what was before
			this.#concept = concept;
			this.#render();
		});
	}

	#ticketRow(t: Ticket) {
		let row = this.#ticketRows.get(t.id);
		if (!row) {
			row = el("li", {}, el("a.link", { href: ticketHref(t.id) }));
			this.#ticketRows.set(t.id, row);
		}
		const link = row.firstElementChild as HTMLElement;
		setText(link, `${ticketRef(t.id)} ${t.title}`);
		reconcile(row, [link, statusTag(t)]);
		return row;
	}

	/** One earlier version, closed; it never changes, so it is built once. */
	#versionRow(v: ConceptVersion) {
		let row = this.#versionRows.get(v.rev);
		if (!row) {
			row = versionItem(v);
			this.#versionRows.set(v.rev, row);
		}
		return row;
	}

	#drawDetail() {
		const c = this.#concept;
		const editing = this.#editing !== undefined;
		const newer = editing && c !== undefined && c.rev !== this.#editing;
		setText(
			this.#title,
			c?.title ?? (this.#missing ? "No such concept" : "Loading…"),
		);
		setText(this.#updated, c ? `Updated ${dateTimeText(c.updatedAt)}` : "");
		this.#archivedMark.hidden = !c?.archived;
		setText(this.#archiveToggle, c?.archived ? "Unarchive" : "Archive");
		this.#actions.hidden = !c || editing;
		this.#plan.hidden = !c || editing;
		if (!c || editing) this.#discuss.hidden = true;
		this.#edit.hidden = !editing;
		this.#newer.hidden = !newer;
		this.#body.hidden = !c || (editing && !newer);
		this.#versions.hidden = !c;
		this.#goalsBox.hidden = !c;
		this.#refsBox.hidden = !c;
		this.#tickets.hidden = !c;
		if (c) {
			const goals = this.#goalsOf(c.id);
			goals.concept = c;
			reconcile(this.#goalsBox, [goals]);
			const refs = this.#refsOf(c.id);
			refs.concept = c;
			reconcile(this.#refsBox, [refs]);
			this.#noVersions.hidden = this.#older?.length !== 0;
			reconcile(
				this.#versionList,
				(this.#older ?? []).map((v) => this.#versionRow(v)),
			);
			this.#noTickets.hidden = this.#linked.length > 0;
			reconcile(
				this.#ticketList,
				this.#linked.map((t) => this.#ticketRow(t)),
			);
		}
		this.#chat.hidden = !c?.session;
		if (c?.session) this.#chat.href = sessionHref(c.session);
		// Drawn again only when it changed: a hint must not drop a selection.
		if (c?.text !== this.#drawn) {
			this.#drawn = c?.text;
			this.#body.replaceChildren(...(c ? renderMarkdown(c.text) : []));
		}
	}
}

customElements.define("fox-concepts", FoxConcepts);

declare global {
	interface HTMLElementTagNameMap {
		"fox-concepts": FoxConcepts;
	}
}
