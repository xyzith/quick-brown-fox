import {
	badRepoSettings,
	type DeployProposal,
	deployScriptPrompt,
	handlesRepo,
	type RepoSettings,
	type RunnerId,
	runnersInOrder,
	type SigningKey,
	signRepoConfig,
} from "../../../shared/src/index.ts";
import { type Api, api } from "./api.ts";
import { backButton } from "./back-button.ts";
import type { KeywordStore } from "./keyword-store.ts";
import "./confirm.ts";
import type { BrowserConn } from "./conn.ts";
import "./diff-view.ts";
import { answer, busyUntil, el, reconcile, setText } from "./dom.ts";
import { formText } from "./form.ts";
import "./gallery.ts";
import {
	createRepo,
	type ListedRepo,
	newRepoFields,
	newRepoSettings,
} from "./repos.ts";
import {
	navigate,
	type RepoRoute,
	type RepoSection,
	repoHref,
	routeHash,
} from "./router.ts";
import { fillRunnerSelect, runnerLabel } from "./runner-select.ts";
import { emit } from "./ticket-util.ts";
import { ToastFeed } from "./toast-feed.ts";
import { textDiff } from "./tool-diff.ts";

/** A repo with all that GET /admin/api/repos says of it (FOX-128). */
interface RepoEntry extends ListedRepo {
	url: string;
	deploy: string;
	signed: boolean;
	/** Which save this is; none = unsigned. */
	version?: string;
	/** The runner that deploys it; none = the one the ticket ran on (FOX-347). */
	deployOn?: RunnerId;
	/** An agent's deploy script waiting for the owner (FOX-131). */
	proposal?: DeployProposal;
}

const PAGES: [section: RepoSection | undefined, name: string][] = [
	[undefined, "Settings"],
	["docs", "Documents"],
	["characters", "Characters"],
	["art", "Art"],
];

/** A labelled line of a repo card: the label above, `value` wrapping (FOX-130). */
const repoLine = (label: string, value: Node) =>
	el("div.repo-line", {}, el("span.sub", {}, label), value);

/**
 * <fox-repos>: the Repos tab (FOX-128). `#/repos` lists the hub's repos
 * (name, Git URL, path, 「Unsigned」 for an imported one nobody saved yet)
 * with 「Add repo」; `#/repos/<name>` is one repo's settings, with links to its
 * documents, characters and art, which `<fox-gallery>` shows. Add and Save sign
 * the settings with this browser's device key (the runners check that
 * signature). The page sets `key` and `conn`, calls `show(route)` for the route
 * and `load()` on a `{t:"repos"}` hint.
 */
export class FoxRepos extends HTMLElement {
	key?: SigningKey;
	conn?: BrowserConn;
	keywords?: KeywordStore;
	readonly #api: Api = api("/admin/api/repos");
	#built = false;
	#repos: RepoEntry[] = [];
	/** The list came at least once: a repo not on it does not exist. */
	#loaded = false;
	#open?: string;
	/** The page of it that is open; none = its settings. */
	#section?: RepoSection;
	#item?: string;
	/** The repo whose settings the boxes hold (filled once per repo, so a reload never eats typing). */
	#filled?: { name: string; version?: string };
	#loads = 0;
	/** The gallery shows the route: a reload of the repo list leaves it alone. */
	#galleryShown = false;
	readonly #toasts = new ToastFeed(this);
	readonly #cards = new Map<string, HTMLAnchorElement>();
	readonly #list = el("div.runner-cards.repo-list.card-grid");
	readonly #addForm = el("fox-form");
	readonly #createForm = el("fox-form");
	readonly #formSlot = el("div.repo-form");
	readonly #pane = el("div");
	readonly #listPane = el("div.repo-pane");
	readonly #detail = el("div.repo-pane.repo-detail");
	readonly #title = el("h2");
	readonly #links = new Map(
		PAGES.map(([section, name]) => [section, el("a.row-link", {}, name)]),
	);
	readonly #pages = el(
		"nav.repo-pages",
		{ "aria-label": "Repo pages" },
		...this.#links.values(),
	);
	readonly #form = el("fox-form");
	readonly #path = el("span.repo-path");
	readonly #delete = el("fox-confirm", {
		label: "Delete",
		confirm: "Confirm delete",
		cancel: "Cancel",
		variant: "danger",
	});
	readonly #deleteCard = el("section.runner-card.repo-delete");
	/** Its tests run in the Claude cloud: to the Tests tab, which has the switch. */
	readonly #cloud = el(
		"a",
		{ href: routeHash({ tab: "daily" }), hidden: true },
		el("fox-tag", {}, "Claude cloud"),
	);
	readonly #gallery = el("fox-gallery");
	readonly #url = el("input", { name: "url", required: true });
	readonly #deploy = el("textarea.repo-deploy", { name: "deploy", rows: "12" });

	readonly #deployOn = el(
		"select",
		{ name: "deployOn" },
		el("option", { value: "" }, "The runner the ticket ran on"),
	);

	readonly #write = el(
		"button",
		{ type: "button", "aria-expanded": "false" },
		"Write with agent",
	);
	readonly #writer = el("div.repo-writer", { hidden: true });
	readonly #runner = el("select");
	readonly #proposal = el("div.repo-proposal", { hidden: true });
	readonly #note = el("p.repo-note");
	readonly #diff = el("fox-diff");
	/** What the proposal block shows now: redrawn only when it changes. */
	#proposed = "";

	connectedCallback() {
		if (this.#built) return;
		this.#built = true;
		this.classList.add("pane", "new", "repos");
		this.#buildList();
		this.#buildDetail();
		this.replaceChildren(this.#pane, this.#toasts.toast);
		this.#render();
	}

	#buildList() {
		this.#addForm.append(
			el(
				"section.runner-card.repo-add",
				{},
				...newRepoFields(),
				el("button.primary", { type: "submit" }, "Add"),
			),
		);
		this.#addForm.submit = (d) =>
			this.#save("POST", "", newRepoSettings(d)).then((ok) => {
				if (ok) this.#closeForm(this.#addForm);
			});
		// FOX-182: a runner makes the repo (one README.md commit on main,
		// pushed to the owner's empty Git URL), then it is listed.
		this.#createForm.append(
			el(
				"section.runner-card.repo-add",
				{},
				el(
					"p.sub",
					{},
					"Make an empty repository at your Git host first (no README, license or .gitignore). A runner commits a README.md on main and pushes it there.",
				),
				...newRepoFields(),
				el("button.primary", { type: "submit" }, "Create"),
			),
		);
		this.#createForm.submit = (d) => this.#create(newRepoSettings(d));
		// Only the open form is in the DOM (both have Name, Git URL, Path).
		const toggle = (label: string, form: HTMLElement) =>
			Object.assign(el("button", {}, label), {
				onclick: () =>
					this.#formSlot.replaceChildren(
						...(this.#formSlot.firstChild === form ? [] : [form]),
					),
			});
		this.#listPane.append(
			el("h2", {}, "Repos"),
			el(
				"p.sub",
				{},
				"Each runner clones a repo the first time a ticket or chat needs it (git clone with the remote fox-sync). Accept runs the repo's deploy script after the merge and push. Settings are signed by this browser; a runner works only with settings signed by a browser paired with it.",
			),
			el(
				"div.repo-buttons",
				{},
				toggle("Add repo", this.#addForm),
				toggle("Create empty repo", this.#createForm),
			),
			this.#formSlot,
			this.#list,
		);
	}

	#buildDetail() {
		const back = backButton(() => navigate("#/repos"));
		// Two cards: the basic info, and the Deploy script (FOX-130).
		this.#form.append(
			el(
				"section.runner-card",
				{},
				this.#cloud,
				repoLine("Path", this.#path),
				el("fox-field", { label: "Git URL", required: true }, this.#url),
			),
			el(
				"section.runner-card.repo-deploy-card",
				{},
				...this.#buildWriter(),
				this.#buildProposal(),
				el("fox-field", { label: "Deploy script" }, this.#deploy),
				el(
					"p.sub",
					{},
					"Run with bash in the runner's clone after Accept merges and pushes (env FOX_TICKET). Empty: nothing is deployed.",
				),
				el("fox-field", { label: "Deploy on" }, this.#deployOn),
				el(
					"p.sub",
					{},
					"The runner chosen here deploys every ticket of this repo, whichever runner it ran on. While it is offline, Accept still merges and pushes; press Accept again once it is back.",
				),
			),
			el("button.primary", { type: "submit" }, "Save"),
		);
		this.#form.submit = (d) => {
			const r = this.#shown();
			if (!r) return;
			const on = formText(d, "deployOn");
			// Signed with the key this browser knows it by, not the hub's word.
			const pub = on && this.conn?.pinnedKey(on);
			if (on && !pub) {
				this.#toasts.error(
					`Deploy on: pair this browser with ${runnerLabel(this.conn?.runners ?? [], on)} first (Runners tab)`,
				);
				return;
			}
			return this.#save(
				"PUT",
				`/${encodeURIComponent(r.name)}`,
				{
					name: r.name,
					path: r.path,
					url: formText(d, "url"),
					deploy: String(d.get("deploy") ?? ""),
					deployOn: on && pub ? { id: on, pub } : undefined,
				},
				this.#filled,
			).then(() => {});
		};
		this.#delete.addEventListener("fox-confirm", (e) =>
			answer(e, this.#remove()),
		);
		this.#deleteCard.append(
			el(
				"p.sub",
				{},
				"Deleting takes the repo off the list and cancels its drafts. Finished tickets and the runners' clones stay. Refused while it has other open tickets.",
			),
			this.#delete,
		);
		this.#gallery.toasts = this.#toasts;
		this.#gallery.keywords = this.keywords;
		this.#detail.append(
			back,
			this.#title,
			this.#pages,
			this.#form,
			this.#gallery,
			this.#deleteCard,
		);
	}

	/** Delete the open repo (FOX-134), then back to the list. */
	async #remove() {
		const name = this.#open;
		if (name === undefined) return;
		try {
			await this.#api("DELETE", `/${encodeURIComponent(name)}`);
			this.#toasts.error("");
			if (this.#open === name) navigate("#/repos");
		} catch (e) {
			this.#toasts.error((e as Error).message);
		}
	}

	/** 「Write with agent」: pick a runner, then start the chat there. */
	#buildWriter() {
		this.#write.onclick = () =>
			this.#toggleWriter(Boolean(this.#writer.hidden));
		const start = el("button.primary", { type: "button" }, "Start");
		start.onclick = () => void busyUntil(start, this.#startWriter());
		this.#writer.append(
			el("fox-field", { label: "Runner" }, this.#runner),
			start,
		);
		return [this.#write, this.#writer];
	}

	#toggleWriter(open: boolean) {
		this.#writer.hidden = !open;
		this.#write.ariaExpanded = String(open);
		if (open) this.#fillRunners();
	}

	/**
	 * The runners that take new chats (FOX-121) and handle the shown repo
	 * (FOX-149), in the owner's order.
	 */
	#fillRunners() {
		if (!this.conn) return;
		const repo = this.#shown()?.name;
		fillRunnerSelect(
			this.#runner,
			runnersInOrder(this.conn.runners, this.conn.order).filter(
				(r) => r.caps.chat && (repo === undefined || handlesRepo(r, repo)),
			),
		);
	}

	/** A runner came, went or was renamed: the open repo's choices follow. */
	runnersChanged() {
		if (this.#shown()) this.#fillDeployOn(this.#deployOn.value);
	}

	/** Every runner, online or not, with `id` chosen, even when it is gone. */
	#fillDeployOn(id: RunnerId | "") {
		const all = this.conn?.runners ?? [];
		const runners: { id: RunnerId; name: string }[] = runnersInOrder(
			all,
			this.conn?.order ?? [],
		);
		if (id && !runners.some((r) => r.id === id))
			runners.push({ id, name: runnerLabel(all, id) });
		fillRunnerSelect(this.#deployOn, runners);
		this.#deployOn.value = id;
	}

	async #startWriter() {
		const r = this.#shown();
		const runner = this.#runner.value;
		try {
			if (!r || !this.conn) throw new Error("Not loaded yet");
			if (!runner) throw new Error("No runner takes new chats");
			const { sessionId } = await this.conn.request<
				{ sessionId: string },
				"session.create"
			>(
				"session.create",
				{
					cwd: r.path,
					prompt: deployScriptPrompt(r.name, r.deploy),
					deployScript: true,
					runner,
				},
				runner,
			);
			this.#toasts.error("");
			this.#toggleWriter(false);
			emit(this, "fox-open-session", sessionId);
		} catch (e) {
			this.#toasts.error((e as Error).message);
		}
	}

	/** An agent's proposal: its note, the diff, and what to do with it. */
	#buildProposal() {
		const use = el("button", { type: "button" }, "Use proposal");
		use.onclick = () => {
			const p = this.#shown()?.proposal;
			if (!p) return;
			this.#deploy.value = p.script;
			this.#deploy.focus();
		};
		const discard = el("button.danger", { type: "button" }, "Discard");
		discard.onclick = () => void busyUntil(discard, this.#discard());
		this.#proposal.append(
			el("strong", {}, "Proposed by an agent"),
			this.#note,
			this.#diff,
			el(
				"p.sub",
				{},
				"Nothing runs it yet: Use proposal puts it in the box below, Save makes it the deploy script.",
			),
			el("div.repo-proposal-actions", {}, use, discard),
		);
		return this.#proposal;
	}

	async #discard() {
		try {
			await this.#api(
				"DELETE",
				`/${encodeURIComponent(this.#open ?? "")}/proposal`,
			);
			this.#toasts.error("");
			await this.load();
		} catch (e) {
			this.#toasts.error((e as Error).message);
		}
	}

	#drawProposal(r: RepoEntry | undefined) {
		const p = r?.proposal;
		const now = r && p ? JSON.stringify([r.name, r.deploy, p]) : "";
		if (now === this.#proposed) return;
		this.#proposed = now;
		this.#proposal.hidden = !p;
		setText(this.#note, p?.note.trim() ?? "");
		if (r && p) this.#diff.diff = textDiff("deploy.sh", r.deploy, p.script);
	}

	/** The repo whose settings are open, once loaded. */
	#shown() {
		return this.#repos.find((r) => r.name === this.#open);
	}

	/** Sign `s` and send it, as a change of `from`; true once the hub stored it. */
	async #save(
		method: "POST" | "PUT",
		path: string,
		s: RepoSettings,
		from?: { version?: string },
	) {
		const bad = badRepoSettings(s);
		try {
			if (bad) throw new Error(bad);
			if (!this.key) throw new Error("No device key");
			const config = await signRepoConfig(this.key, s);
			await this.#api(method, path, { config, version: from?.version });
			if (from) from.version = config.id;
			this.#toasts.error("");
			await this.load();
			return true;
		} catch (e) {
			this.#toasts.error((e as Error).message);
			return false;
		}
	}

	#closeForm(f: HTMLElement & { form: HTMLFormElement }) {
		f.remove();
		f.form.reset();
	}

	/** Create empty repo (FOX-182): made by a runner, then listed. */
	async #create(s: RepoSettings) {
		try {
			if (!this.conn) throw new Error("Not connected");
			await createRepo(this.conn, s, this.#repos);
			this.#toasts.error("");
			this.#closeForm(this.#createForm);
			await this.load();
		} catch (e) {
			this.#toasts.error((e as Error).message);
		}
	}

	/** The route: the list, or a page of `repo`. */
	show({ repo, section, item }: RepoRoute) {
		if (repo !== this.#open) {
			// A Delete asked about one repo must not be confirmed on another.
			this.#delete.reset();
			this.#toggleWriter(false);
		}
		this.#open = repo;
		this.#section = section;
		this.#item = item;
		this.#galleryShown = false;
		this.#render();
		void this.load();
	}

	async load() {
		const n = ++this.#loads;
		try {
			const r = await this.#api<{ repos: RepoEntry[] }>("GET");
			if (n !== this.#loads) return;
			this.#repos = r.repos;
			this.#loaded = true;
			this.#toasts.failure("");
		} catch (e) {
			if (n === this.#loads) this.#toasts.failure((e as Error).message);
		}
		this.#render();
	}

	#render() {
		if (!this.#built) return;
		const open = this.#shown();
		// Only the shown pane is in the DOM (its labels then name one box).
		const pane = this.#open === undefined ? this.#listPane : this.#detail;
		if (this.#pane.firstChild !== pane) this.#pane.replaceChildren(pane);
		reconcile(
			this.#list,
			this.#repos.map((r) => this.#card(r)),
		);
		// Deleted: one added again by that name fills the boxes anew.
		if (!this.#repos.some((r) => r.name === this.#filled?.name))
			this.#filled = undefined;
		if (this.#open === undefined) return;
		this.#renderPage(open);
		this.#cloud.hidden = !open?.cloud;
		setText(this.#title, this.#open);
		setText(
			this.#path,
			open
				? `${open.path} (under each runner's home; cannot be changed)`
				: this.#loaded
					? "No such repo"
					: "Loading…",
		);
		if (open && this.#filled?.name !== open.name) {
			this.#filled = { name: open.name, version: open.version };
			this.#url.value = open.url;
			this.#deploy.value = open.deploy;
			this.#fillDeployOn(open.deployOn ?? "");
		} else this.runnersChanged();
		this.#drawProposal(open);
		if (!this.#writer.hidden) this.#fillRunners();
	}

	/** Shows the route's page alone; the settings are only hidden, so what was typed stays. */
	#renderPage(open: RepoEntry | undefined) {
		const section = this.#section;
		this.#pages.hidden = !open;
		this.#form.hidden = Boolean(section && (open || !this.#loaded));
		this.#deleteCard.hidden = !open || Boolean(section);
		this.#gallery.hidden = !open || !section;
		if (!open || !section) this.#gallery.close();
		if (!open) return;
		for (const [to, link] of this.#links) {
			link.href = repoHref(open.name, to);
			link.ariaCurrent = to === section ? "page" : null;
		}
		if (!section || !this.conn || this.#galleryShown) return;
		this.#galleryShown = true;
		this.#gallery.show(this.conn, open.name, section, this.#item);
	}

	/**
	 * One list card, keyed by name (FOX-130: like a Runner card): the name
	 * and its tags, then the path and the Git URL on lines of their own; a
	 * link to the repo's settings.
	 */
	#card(r: RepoEntry) {
		let a = this.#cards.get(r.name);
		if (!a) {
			a = el("a.runner-card.repo-card", {
				href: repoHref(r.name),
				"data-repo": r.name,
			});
			this.#cards.set(r.name, a);
		}
		a.replaceChildren(
			el(
				"div.repo-head",
				{},
				el("strong", {}, r.name),
				...(r.signed ? [] : [el("fox-tag", { tone: "bad" }, "Unsigned")]),
				r.deploy.trim()
					? el("fox-tag", { tone: "good" }, "Deploys")
					: el("fox-tag", { tone: "muted" }, "No deploy"),
				r.cloud && el("fox-tag", {}, "Claude cloud"),
			),
			repoLine("Path", el("span", {}, r.path)),
			repoLine("Git URL", el("span", {}, r.url)),
		);
		return a;
	}
}

customElements.define("fox-repos", FoxRepos);

declare global {
	interface HTMLElementTagNameMap {
		"fox-repos": FoxRepos;
	}
}
