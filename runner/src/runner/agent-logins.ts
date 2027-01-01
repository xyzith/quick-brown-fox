import { watch } from "node:fs";
import { join } from "node:path";
import {
	type AgentAdd,
	type AgentDelete,
	type AgentLabel,
	MAX_AGENTS,
	type RunnerClaude,
	type RunnerEnv,
	type RunnerLogin,
} from "@fox/shared";
import {
	type Agent,
	type AgentRecord,
	agentDir,
	dropAgentDir,
	LEGACY_AGENT,
	newAgentId,
	writeAgents,
} from "../agents.ts";
import {
	claudeLogin,
	claudeLoginCommand,
	LoginFlow,
	loginProblem,
} from "../claude-auth.ts";
import { shareConfig } from "../claude-config.ts";
import {
	grokLogin,
	grokLoginCommand,
	grokProblem,
	openGrok,
	saveGrokPlan,
} from "../grok/agent.ts";
import { grokUsage } from "../grok/usage.ts";
import { DEFAULT_THRESHOLDS, QuotaStore, type Thresholds } from "../quota.ts";
import { claudeProbe, type ProbeCli, QuotaProbe } from "../quota-probe.ts";
import type { Runner } from "../runner.ts";
import { selfCheck } from "../self-check.ts";
import { ensurePrivateDir } from "../store.ts";
import { NO_AGENT } from "./common.ts";

/** The runner's agents (FOX-177): their logins, usage probes and the self-check. */
export class AgentLogins {
	readonly #r: Runner;

	constructor(r: Runner) {
		this.#r = r;
	}

	/** FOX-177: its agents (one AI account login each), in add order. */
	readonly list: Agent[] = [];
	/** The Grok CLI, there or not (FOX-175). */
	grok = "";
	/** Last self-check result, and what the hub was last told of it. */
	env?: RunnerEnv;
	#envSent = "";
	/** The accounts' thresholds from the hub (ThresholdsFrame), as shares. */
	thresholds = new Map<string, Thresholds>();

	/** An agent by id; with none given the first one (what ran before agents). */
	get(id?: string): Agent | undefined {
		return id === undefined ? this.list[0] : this.list.find((a) => a.id === id);
	}

	/**
	 * An agent of agents.json as this runner runs it. The legacy one
	 * (LEGACY_AGENT) is the runner's claude as before agents: its config
	 * dir and quota.json; any other its own dir, its config dir sharing the
	 * owner's setup like a runner's own (FOX-107).
	 */
	async openAgent(r: AgentRecord): Promise<Agent> {
		const { stateDir } = this.#r.o.paths;
		const thresholds = () => this.#thresholdsOf(r.id);
		if (r.id === LEGACY_AGENT)
			return {
				...r,
				configDir: this.#r.install.claudeConfigDir,
				claude: this.#r.claude,
				quota: await QuotaStore.open(stateDir, thresholds),
				login: {},
			};
		const dir = agentDir(stateDir, r.id);
		if (r.kind === "grok") {
			const home = join(dir, "grok");
			return {
				...r,
				configDir: home,
				claude: await openGrok(this.grok, home),
				quota: await QuotaStore.open(dir, thresholds),
				login: {},
			};
		}
		const configDir = join(dir, "claude");
		await ensurePrivateDir(configDir);
		const guard = await shareConfig(
			configDir,
			join(this.#r.home, ".claude"),
			this.#r.log,
			join(dir, "claude-copies.json"),
		);
		return {
			...r,
			configDir,
			claude: {
				...this.#r.o.claude,
				env: { ...this.#r.o.claude.env, CLAUDE_CONFIG_DIR: configDir },
				guard,
			},
			quota: await QuotaStore.open(dir, thresholds),
			login: {},
		};
	}

	/** Where that agent's account stops new tickets, as the hub said (FOX-197). */
	#thresholdsOf(agent: string): Thresholds {
		const account = this.get(agent)?.login.account;
		return (
			(account !== undefined && this.thresholds.get(account)) ||
			DEFAULT_THRESHOLDS
		);
	}

	/**
	 * Keeps a claude agent's quota fresh while no session of it runs (FOX-43).
	 * A Grok agent's login file is watched instead (its CLI may drop a login
	 * any time): the self-check starts its probe with its login.
	 */
	startProbe(a: Agent) {
		if (a.kind === "grok") {
			// One write is several events: one check for them all.
			let soon: NodeJS.Timeout | undefined;
			a.watch = watch(a.configDir, (_event, name) => {
				if (name !== "auth.json") return;
				clearTimeout(soon);
				soon = setTimeout(() => {
					if (!this.#r.stopped) void this.selfCheck();
				}, 100).unref();
			});
			return;
		}
		a.probe = this.#probe(a, claudeProbe(a.claude), () => a.quota.observedAt);
		a.probe.start();
	}

	/**
	 * A Grok account's usage (FOX-230): read as soon as it is logged in, then
	 * on the timer whether or not a session runs, since none carries it.
	 */
	#startGrokProbe(a: Agent) {
		a.probe?.stop();
		a.probe = undefined;
		if (!a.login.loggedIn || this.#r.stopped || !this.list.includes(a)) return;
		a.probe = this.#probe(a, grokUsage(this.grok, a.claude.env), () => 0);
		a.probe.start();
	}

	#probe(a: Agent, cli: ProbeCli, lastEventAt: () => number | undefined) {
		return new QuotaProbe(cli, {
			cwd: this.#r.o.paths.stateDir,
			idleMs: this.#r.o.quotaProbeIdleMs,
			timeoutMs: this.#r.o.quotaProbeTimeoutMs,
			lastEventAt,
			onUsage: ({ windows, plan }) =>
				this.#r.quotaWatch.quotaLater(async () => {
					await this.#r.quotaWatch.observeQuota(a, "quota-probe", windows);
					if (!plan || plan === a.login.plan) return;
					await saveGrokPlan(a.configDir, plan);
					// Only the plan can change: no need for a whole self-check.
					a.login = { ...a.login, plan };
					this.#r.statusChanged();
				}),
			log: (m) => this.#r.log(`agent ${a.id}: ${m}`),
		});
	}

	/** The card's view of an agent's claude (FOX-105). */
	claudeOf(a: Agent | undefined): RunnerClaude {
		return {
			...a?.login,
			...(this.#r.working > 0 && { working: this.#r.working }),
			...(a?.flow && { login: true }),
			...(a?.loginError && { loginError: a.loginError }),
		};
	}

	/** What the self-check reports, as compared to see a change. */
	#envKey(): string {
		return JSON.stringify([
			this.env,
			this.list.map((a) => [a.id, a.login, a.problem]),
		]);
	}

	/** A status frame goes out now: later changes are compared with this. */
	markSent() {
		if (this.env) this.#envSent = this.#envKey();
	}

	/** A new agent (FOX-177): its own login dir, logged out until the owner logs it in. */
	async addAgent({ kind }: AgentAdd): Promise<{ agent: string }> {
		if (this.list.length >= MAX_AGENTS)
			throw new Error(`This runner has ${MAX_AGENTS} agents already`);
		const missing = kind === "grok" && (await grokProblem(this.grok));
		if (missing) throw new Error(missing);
		let id = newAgentId(kind);
		while (this.list.some((a) => a.id === id)) id = newAgentId(kind);
		const a = await this.openAgent({ id, kind });
		this.list.push(a);
		await writeAgents(this.#r.o.paths.stateDir, this.list);
		this.startProbe(a);
		this.#r.log(`agent ${id} (${kind}) added`);
		await this.selfCheck();
		this.#r.statusChanged();
		return { agent: id };
	}

	/** The owner's name for a Grok agent's account (FOX-175), "" = none. */
	async labelAgent({ agent, label }: AgentLabel): Promise<{ label: string }> {
		const a = this.agentOrThrow(agent);
		if (a.kind !== "grok")
			throw new Error("Only a Grok agent takes an account label");
		a.label = label || undefined;
		await writeAgents(this.#r.o.paths.stateDir, this.list);
		// Only its account can change: no need for a whole self-check.
		if (a.login.loggedIn) a.login = await grokLogin(a.configDir, a);
		this.#r.statusChanged();
		return { label };
	}

	/**
	 * Deletes an agent and its login data (FOX-177). Refused while a session
	 * of it is not archived (decision D1); the hub refuses it before that
	 * while an unfinished ticket ran on it. The legacy agent's login dir is
	 * the machine's install (decision D2): kept.
	 */
	async deleteAgent({ agent }: AgentDelete): Promise<{ deleted: string }> {
		const a = this.list.find((x) => x.id === agent);
		if (!a) throw new Error(`No agent ${agent} on this runner`);
		const open = await this.#r.sessions.sessionsOf(agent, a === this.list[0]);
		if (open.length)
			throw new Error(
				`Agent ${agent} has a session that is not archived (${open.join(", ")}): archive it first`,
			);
		a.probe?.stop();
		a.watch?.close();
		a.flow?.cancel();
		this.list.splice(this.list.indexOf(a), 1);
		await writeAgents(this.#r.o.paths.stateDir, this.list);
		await dropAgentDir(this.#r.o.paths.stateDir, agent);
		this.#r.log(`agent ${agent} deleted`);
		await this.selfCheck();
		this.#r.statusChanged();
		return { deleted: agent };
	}

	/** The page's CLI login of an agent (FOX-105); see LoginFlow. */
	async runLogin(l: RunnerLogin): Promise<unknown> {
		const a = this.agentOrThrow(l.agent);
		if (l.action === "cancel") {
			if (!a.flow) throw new Error("No login is running");
			a.flow.cancel();
			await a.flow.ended;
			return { cancelled: true };
		}
		if (l.action === "code") {
			const flow = a.flow;
			if (!flow) throw new Error("No login is running; start it again");
			await flow.code(l.code);
			return { loggedIn: true };
		}
		a.flow?.cancel();
		await a.flow?.ended;
		const flow = new LoginFlow(
			a.kind === "grok"
				? grokLoginCommand(this.grok, a.configDir)
				: claudeLoginCommand(a),
			this.#r.o.loginTimeoutMs ?? 10 * 60_000,
		);
		a.flow = flow;
		a.loginError = undefined;
		this.#r.log(`${a.kind} login of agent ${a.id} started from the page`);
		void flow.ended.then(async (why) => {
			if (a.flow === flow) a.flow = undefined;
			a.loginError = why;
			this.#r.log(
				`${a.kind} login of agent ${a.id} ${why ? `failed: ${why}` : "done"}`,
			);
			if (this.#r.stopped) return; // stop() cancelled it
			// Logged in (or not): the self-check says so, and tickets follow.
			await this.selfCheck();
			this.#r.statusChanged();
		});
		try {
			const url = await flow.url();
			const code = a.kind === "grok" ? await flow.deviceCode() : undefined;
			this.#r.statusChanged();
			return { url, ...(code && { code }) };
		} catch (e) {
			flow.cancel();
			throw e;
		}
	}

	/** Self-checks run one at a time (FOX-105): one begun before a login ends never lands after the one that sees it. */
	checks: Promise<unknown> = Promise.resolve();

	/** Self-checks asked for that have not ended. */
	#pending = 0;

	/** Re-run the self-check; tell the hub if the result changed. */
	selfCheck(): Promise<RunnerEnv> {
		this.#pending++;
		const run = this.checks.then(() => this.#runSelfCheck());
		this.checks = run
			.catch(() => {})
			.finally(() => {
				this.#pending--;
			});
		return run;
	}

	/**
	 * The timer's self-check: left out while another has not ended, else slow
	 * ones queue up without end and a ticket's start waits for them all.
	 */
	timedSelfCheck() {
		if (this.#pending === 0) void this.selfCheck();
	}

	async #runSelfCheck(): Promise<RunnerEnv> {
		const env = await selfCheck(
			this.#r.o.claude.bin,
			this.#r.repos.list,
			this.#r.repos.root,
			!this.#r.o.repos,
		);
		// Off-list ticket repos found missing stay reported until they appear.
		for (const [repo, why] of this.#r.repos.missing)
			if (await this.#r.repos.here(repo)) this.#r.repos.missing.delete(repo);
			else env.repos = { ...env.repos, [repo]: why };
		const sandbox = await this.#r.sandbox.problem();
		if (sandbox) env.sandbox = sandbox;
		if (this.#r.migrationFailed) env.migration = this.#r.migrationFailed;
		// Logged in (FOX-105): only once its CLI runs at all; each agent its
		// own login (FOX-177). The runner's own problem only when no agent
		// can run.
		const missing = {
			claude: env.claude,
			grok: await grokProblem(this.grok),
		};
		delete env.claude;
		for (const a of [...this.list]) {
			const why = missing[a.kind];
			const grok = a.kind === "grok";
			const login = why
				? {}
				: await (grok ? grokLogin(a.configDir, a) : claudeLogin(a));
			const switched = login.account !== a.login.account;
			a.login = login;
			if (grok && switched) this.#startGrokProbe(a);
			a.problem =
				why ?? loginProblem(login, Date.now(), grok ? "Grok" : "claude");
		}
		if (this.list.every((a) => a.problem))
			env.claude = this.list[0]?.problem ?? missing.claude ?? NO_AGENT;
		this.env = env;
		if (this.#envKey() !== this.#envSent) {
			const json = JSON.stringify(env);
			this.#r.log(`self-check: ${json === "{}" ? "ok" : json}`);
			this.#r.statusChanged();
		}
		return env;
	}

	/** The agent named, else the first (a new chat, a login; FOX-177); none → why. */
	agentOrThrow(named?: string): Agent {
		const a = this.get(named);
		if (a) return a;
		throw new Error(
			named
				? `No agent ${named} on this runner`
				: "This runner has no agent: add one first",
		);
	}
}
