import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { DeployJobFrame, DeployStateFrame, RunnerId } from "@fox/shared";
import { ticketRef } from "@fox/shared";
import { git, runDeploy } from "../accept.ts";
import type { Runner } from "../runner.ts";
import {
	checkedOut,
	commitOf,
	hasSyncRemote,
	SYNC_REMOTE,
	syncBase,
} from "../sync.ts";
import { isAncestor } from "../worktree.ts";
import { HUB_WAIT_MS, HubAway } from "./common.ts";

/** How often a deploy is asked for again until it is over. */
const ASK_MS = 3000;

/** How long that runner may be away, e.g. restarting after its last deploy, before it counts as offline. */
export const DEPLOY_AWAY_MS = 45_000;

type Outcome = { ok: boolean; text: string };

/**
 * Deploys on the runner a repo's signed settings name (FOX-347): `ask` is
 * the side whose 驗收 wants one, `job` the side that runs it. The hub only
 * passes the frames on and keeps nothing, so a deploy that restarts the hub
 * loses nothing: the asking side repeats its question, and the running side
 * knows the job by its id, on disk too, and never runs it twice.
 */
export class Deploys {
	readonly #r: Runner;

	constructor(r: Runner) {
		this.#r = r;
	}

	/** The deploys this runner waits for, by job: what to do with an answer. */
	readonly #asked = new Map<string, (f: DeployStateFrame) => void>();

	/** The deploys asked of this runner since it started, with how each ended. */
	readonly #jobs = new Map<string, Outcome | undefined>();

	/** Those not over, or whose outcome is not told yet: a restart waits for them. */
	running = 0;

	/**
	 * Has runner `to` deploy the base with `commit`; `sent` is called once it
	 * was handed the job. Away for DEPLOY_AWAY_MS before any try can have
	 * reached it, it is offline; later (the deploy may restart the hub) it has
	 * HUB_WAIT_MS to be heard again. Never throws.
	 */
	async ask(
		d: { to: RunnerId; ticket: number; commit: string },
		onSent: () => Promise<unknown>,
	): Promise<Outcome> {
		const { to, ticket, commit } = d;
		const again = "Once fixed, pressing Accept again only reruns the deploy";
		if (to === this.#r.id)
			return {
				ok: false,
				text: `the signed Deploy on names this runner's id with another key, so nothing was deployed. Choose it again in the Repos tab and press Save. ${again}`,
			};
		const job = randomUUID();
		const over = Promise.withResolvers<Outcome>();
		const awayMs = this.#r.o.deployAwayMs ?? DEPLOY_AWAY_MS;
		/** When the hub first said that it is not connected. */
		let away: number | undefined;
		let heard = performance.now();
		let sent = false;
		/** A try whose answer was lost: the hub may have passed it on. */
		let maybe = false;
		this.#asked.set(job, (f) => {
			if (f.from !== to) return;
			heard = performance.now();
			if (f.ok !== undefined) over.resolve({ ok: f.ok, text: f.text ?? "" });
		});
		try {
			for (;;) {
				if (this.#r.stopped) throw new Error("this runner stopped");
				// Connected but not let in yet, the hub refuses every op.
				const paired = this.#r.hubState === "paired";
				try {
					if (!paired) throw new HubAway("hub not connected; try again");
					const r = (await this.#r.ticketCall(ticket, "runner", "deploy", {
						job,
						to,
						commit,
					})) as { sent: boolean };
					if (r.sent && !sent) {
						sent = true;
						await onSent();
					} else if (!r.sent && !sent && !maybe) {
						away ??= performance.now();
						if (performance.now() - away > awayMs)
							return {
								ok: false,
								text: `runner (${to}), which deploys this repo, is offline, so nothing was deployed. Once it is online, press Accept again: it only runs the deploy`,
							};
					}
				} catch (e) {
					if (!(e instanceof HubAway)) throw e;
					if (paired) maybe = true;
					// It has to find the hub again too.
					away = undefined;
				}
				const end = await Promise.race([over.promise, sleep(ASK_MS)]);
				if (end)
					return end.ok
						? end
						: {
								ok: false,
								text: `the deploy on runner (${to}) failed. ${again}:\n${end.text}`,
							};
				if (performance.now() - heard > HUB_WAIT_MS)
					throw new Error(
						"nothing was heard of it for 5 minutes; it may have run",
					);
			}
		} catch (e) {
			return {
				ok: false,
				text: `the deploy on runner (${to}) is not known to have worked: ${(e as Error).message}. ${again}`,
			};
		} finally {
			this.#asked.delete(job);
		}
	}

	/** An answer to a deploy asked for here; one nobody waits for is dropped. */
	state(f: DeployStateFrame) {
		this.#asked.get(f.job)?.(f);
	}

	/**
	 * Another runner's 驗收 asks this one to deploy. Neither it nor the hub is
	 * trusted: see #deploy for what is checked.
	 */
	async job(f: DeployJobFrame) {
		if (this.#jobs.has(f.job)) {
			const known = this.#jobs.get(f.job);
			return void this.#answer(f, known).catch(() => {});
		}
		// Asked again soon; by then this runner is back, or offline.
		if (this.#r.restarting || this.#r.stopped) return;
		this.#jobs.set(f.job, undefined);
		this.running++;
		this.#r.shutdown.busyChanged();
		const name = `deploy ${f.job} (${ticketRef(f.ticket)}, ${f.repo})`;
		try {
			void this.#answer(f).catch(() => {});
			let end = await this.#recorded(f.job);
			if (!end) {
				end = await this.#deploy(f).catch((e: Error) => ({
					ok: false,
					text: e.message,
				}));
				this.#jobs.set(f.job, end);
				await this.#record(f.job, end);
			}
			this.#jobs.set(f.job, end);
			this.#r.log(`${name}: ${end.ok ? "done" : `failed: ${end.text}`}`);
			await this.#report(f, end);
		} catch (e) {
			this.#r.log(`${name}: outcome not sent: ${(e as Error).message}`);
		} finally {
			this.running--;
			this.#r.shutdown.busyChanged();
			void this.#r.maybeRestart();
		}
	}

	#file(job: string) {
		return join(this.#r.o.paths.stateDir, "deploys", "jobs", `${job}.json`);
	}

	/**
	 * Keeps on disk that `job`'s script is about to run (no `end`), or how the
	 * job ended: asked again after a restart of this runner, it is not run again.
	 */
	async #record(job: string, end?: Outcome) {
		const file = this.#file(job);
		await mkdir(join(file, ".."), { recursive: true, mode: 0o700 });
		await writeFile(file, JSON.stringify(end ?? {}), { mode: 0o600 });
	}

	/** How `job` ended before this runner restarted; undefined = never begun. */
	async #recorded(job: string): Promise<Outcome | undefined> {
		const text = await readFile(this.#file(job), "utf8").catch((e) => {
			if (e.code === "ENOENT") return undefined;
			throw e;
		});
		if (text === undefined) return undefined;
		// Cut off while writing reads as begun: the script ran either way.
		let end: Partial<Outcome> = {};
		try {
			end = JSON.parse(text);
		} catch {}
		return typeof end.ok === "boolean"
			? { ok: end.ok, text: end.text ?? "" }
			: {
					ok: false,
					text: "The runner restarted during the deploy: how it ended is not known",
				};
	}

	/**
	 * Repo `name`'s signed settings, unless they are older than some this
	 * runner has seen (their signing times are kept on disk): a hub cannot
	 * bring back a script or a Deploy on the owner has replaced. Every deploy,
	 * this runner's own 驗收 included, reads them here.
	 */
	async settings(name: string, patient: boolean) {
		const set = await this.#r.repos.repoSettings(name, patient);
		if (!set.ok) return set;
		// No await from here on: two reads at a time cannot lose a time.
		const dir = join(this.#r.o.paths.stateDir, "deploys");
		const file = join(dir, "signed.json");
		const seen: Record<string, number> = existsSync(file)
			? JSON.parse(readFileSync(file, "utf8"))
			: {};
		const newest = Object.hasOwn(seen, name) ? (seen[name] ?? 0) : 0;
		if (set.signedAt < newest)
			return {
				ok: false as const,
				reason: "older" as const,
				error: `the settings of repo ${name} are older than ones this runner has seen: open it in the Repos tab and press Save`,
			};
		if (set.signedAt > newest) {
			seen[name] = set.signedAt;
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			// Renamed into place: cut off while writing, it would stop every deploy.
			const tmp = `${file}.tmp`;
			writeFileSync(tmp, JSON.stringify(seen), { mode: 0o600 });
			renameSync(tmp, file);
		}
		return set;
	}

	/** The hub's repo list came or changed: remember what is signed now. */
	async noteSettings() {
		for (const r of this.#r.repos.list)
			await this.settings(r.name, false).catch((e: Error) =>
				this.#r.log(`settings of repo ${r.name} not noted: ${e.message}`),
			);
	}

	/** Tells the asking runner; false when it is not connected. */
	async #answer(f: DeployJobFrame, end?: Outcome): Promise<boolean> {
		const r = (await this.#r.ticketCall(undefined, "runner", "deploy.state", {
			to: f.from,
			job: f.job,
			...end,
		})) as { sent: boolean };
		return r.sent;
	}

	/** The outcome, until the asking runner has it or no longer waits. */
	#report(f: DeployJobFrame, end: Outcome) {
		return this.#r.whenHub(async () => {
			if (!(await this.#answer(f, end)))
				throw new HubAway(`runner ${f.from} is away`);
		});
	}

	/**
	 * Runs the script the owner signed, on fox-sync's newest base, only if the
	 * signed settings name this very runner and that base has the ticket's
	 * commit. In the repo's accept queue, so one at a time, and never while a
	 * 驗收 here moves the checkout.
	 */
	#deploy(f: DeployJobFrame): Promise<Outcome> {
		return this.#r.accepts.inTurn(f.repo, async () => {
			if (this.#r.stopped) throw new Error("The runner is stopping");
			const { repos } = this.#r;
			const set = await this.settings(f.repo, true);
			if (!set.ok) throw new Error(`Refused: ${set.error}`);
			const { deploy, deployOn } = set.settings;
			if (deployOn?.pub !== this.#r.pub)
				throw new Error(
					`Refused: the owner's signed settings of repo ${f.repo} do not name this runner in Deploy on`,
				);
			if (!deploy)
				throw new Error(`Refused: repo ${f.repo} has no deploy script`);
			const problem = await repos.cloneProblem(f.repo);
			if (problem) throw new Error(problem);
			const dir = repos.dir(f.repo);
			await this.#toBase(dir, f.commit);
			const { stateDir } = this.#r.o.paths;
			await this.#record(f.job);
			const d = await runDeploy(dir, deploy, f.ticket, stateDir);
			return {
				ok: d.ok,
				text: d.ok ? "" : `exit ${d.code}, log ${d.log}\n${d.tail}`,
			};
		});
	}

	/** Brings the checkout to exactly fox-sync's base, which must have `commit`. */
	async #toBase(dir: string, commit: string) {
		const top = await git(dir, ["rev-parse", "--show-toplevel"]);
		if (!(await hasSyncRemote(top)))
			throw new Error(`Refused: ${top} has no remote ${SYNC_REMOTE}`);
		const synced = await syncBase(top);
		if (!synced.ok) throw new Error(synced.reason);
		const base = await checkedOut(top);
		const remote =
			base && (await commitOf(top, `refs/remotes/${SYNC_REMOTE}/${base}`));
		if (!remote)
			throw new Error(`Refused: ${top} is not on a branch of ${SYNC_REMOTE}`);
		if (!(await isAncestor(top, commit, remote)))
			throw new Error(
				`Refused: commit ${commit.slice(0, 8)} is not on ${SYNC_REMOTE}/${base}`,
			);
		if ((await commitOf(top, "HEAD")) !== remote)
			throw new Error(
				`Refused: ${top} has commits that are not on ${SYNC_REMOTE}/${base}`,
			);
		const changed = ["status", "--porcelain", "--untracked-files=no"];
		if (await git(top, changed))
			throw new Error(`Refused: ${top} has uncommitted changes`);
	}
}
