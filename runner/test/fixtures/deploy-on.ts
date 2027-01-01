/**
 * FOX-347: a repo's deploys run on the runner its signed settings name
 * ("Deploy on"). On the worlds of repo-runners.ts, repo `fox`: tickets run
 * on NOVA (`nova`, the ticket's A) or Rho (`rho`, B), both with a clone.
 * The deploy script notes `start|end <ticket> <cwd> <HEAD>` in a file of
 * the world and waits between them while the test holds it.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	type DeployJobFrame,
	type RunnerId,
	signRepoConfig,
} from "@fox/shared";
import { loadOrCreateRunnerKey, readJson } from "../../src/store.ts";
import {
	type RrWorld,
	rrApi,
	rrDevice,
	rrDeviceKey,
	rrPath,
	rrReady,
	rrRunner,
	rrTicket,
	rrWorld,
} from "./repo-runners.ts";
import { repoTamper } from "./repo-world.ts";
import { git, waitFor } from "./util.ts";

export const DO_REPO = "fox";
/** The last line the deploy script prints. */
export const DO_LAST = "last-line-of-the-deploy";

const runsFile = (w: RrWorld) => join(w.dir, "deploy-runs");
const holdFile = (w: RrWorld) => join(w.dir, "deploy-hold");

/** The deploy script: see the file's header; it ends with `code`. */
export function doScript(w: RrWorld, code = 0) {
	const runs = JSON.stringify(runsFile(w));
	return `note() { echo "$1 $FOX_TICKET $PWD $(git rev-parse HEAD)" >> ${runs}; }
note start
sleep 0.3
while [ -e ${JSON.stringify(holdFile(w))} ]; do sleep 0.05; done
note end
echo ${DO_LAST}
exit ${code}
`;
}

/** Deploys that start from now on wait until doRelease. */
export const doHold = (w: RrWorld) => writeFile(holdFile(w), "");
export const doRelease = (w: RrWorld) => rm(holdFile(w), { force: true });

export interface DeployRun {
	ev: "start" | "end";
	ticket: number;
	/** The runner whose clone it ran in. */
	on: RunnerId;
	/** The commit checked out there. */
	head: string;
}

export async function doRuns(w: RrWorld): Promise<DeployRun[]> {
	const text = await readFile(runsFile(w), "utf8").catch(() => "");
	return text
		.split("\n")
		.filter(Boolean)
		.map((l) => {
			const [ev, ticket, cwd, head] = l.split(" ");
			const on = Object.keys(w.homes).find((id) => cwd === doClone(w, id));
			assert.ok(on, `a deploy ran outside both clones: ${cwd}`);
			return { ev, ticket: Number(ticket), on, head } as DeployRun;
		});
}

/** The deploys that began, in order. */
export const doStarts = async (w: RrWorld) =>
	(await doRuns(w)).filter((r) => r.ev === "start");

/** A deploy has begun; it. */
export const doStarted = (w: RrWorld) =>
	waitFor(async () => (await doStarts(w))[0], "a deploy started");

/** Runner `id`'s clone of the repo. */
export const doClone = (w: RrWorld, id: RunnerId) =>
	join(w.homes[id], rrPath(DO_REPO));

/** The base's tip on fox-sync. */
export const doTip = (w: RrWorld) => git(w.ups[DO_REPO], "rev-parse", "main");

/** The titles on fox-sync's base that `commit` holds, newest first. */
export const doSubjects = (w: RrWorld, commit = "main") =>
	git(w.ups[DO_REPO], "log", "--format=%s", commit).split("\n");

/** Runner `id` as a browser paired with it signs it into Deploy on. */
const doRunner = async (w: RrWorld, id: RunnerId) => ({
	id,
	pub: (await loadOrCreateRunnerKey(w.paths[id].configDir)).pub,
});

/** Repo settings as the owner saves them (`deployOn` undefined: unspecified). */
export async function doSettings(
	w: RrWorld,
	deployOn: RunnerId | undefined,
	deploy = doScript(w),
) {
	const settings = {
		name: DO_REPO,
		url: w.ups[DO_REPO],
		path: rrPath(DO_REPO),
		deploy,
		...(deployOn && { deployOn: await doRunner(w, deployOn) }),
	};
	await doSave(w, await signRepoConfig(rrDeviceKey(), settings));
}

export async function doSave(w: RrWorld, config: unknown) {
	const version = w.repos.get(DO_REPO)?.config?.id;
	const r = await rrApi(w, "PUT", `/repos/${DO_REPO}`, { config, version });
	assert.equal(r.status, 200, `save the repo settings: ${r.text}`);
}

/** A world with both runners online and the device, Deploy on = `deployOn`. */
export async function doWorld(deployOn?: RunnerId, code = 0) {
	const w = await rrWorld();
	await doSettings(w, deployOn, doScript(w, code));
	await rrRunner(w, "nova");
	await rrRunner(w, "rho");
	const d = await rrDevice(w);
	await waitFor(() => d.isOnline("nova") && d.isOnline("rho"), "both online");
	return { w, d };
}

/**
 * A ticket that ran on `on` and is in review, as its hand-in leaves it: a
 * branch off the base with one commit writing `<name>.txt`, pushed to
 * fox-sync. Accepted, it is the commit `feat: Add <name>` (doTitle).
 */
export async function doHandIn(w: RrWorld, on: RunnerId, name: string) {
	const id = await rrReady(w, `Add ${name}`, DO_REPO);
	const sid = `${on}-hand-${id}`;
	w.tickets.start(id, sid, on);
	const dir = doClone(w, on);
	const branch = `fox/hand-${id}`;
	git(dir, "fetch", "-q", "fox-sync");
	const wt = join(w.dir, `wt-${id}`);
	git(dir, "worktree", "add", "-q", "-b", branch, wt, "fox-sync/main");
	await writeFile(join(wt, `${name}.txt`), `${name}\n`);
	git(wt, "add", ".");
	git(wt, "commit", "-qm", `Add ${name}`);
	const head = git(wt, "rev-parse", "HEAD");
	git(wt, "push", "-q", "fox-sync", `+${branch}:${branch}`);
	git(dir, "worktree", "remove", "--force", wt);
	w.tickets.sessionOp(id, sid, "status", {
		status: "review",
		subject: `Add ${name}`,
		branch,
		head,
	});
	return { id, head };
}

export const doTitle = (name: string) => `feat: Add ${name}`;

/** Every event text of ticket `id`. */
export const doTexts = (w: RrWorld, id: number) =>
	w.tickets
		.events(id)
		.map((e) => e.text)
		.join("\n");

/** Ticket `id`'s events match `re`; them. */
export const doSays = (w: RrWorld, id: number, re: RegExp) =>
	waitFor(() => re.test(doTexts(w, id)) && doTexts(w, id), `says ${re}`).catch(
		(e: Error) => {
			throw new Error(`${e.message}; events: ${doTexts(w, id)}`);
		},
	);

export const doDone = (w: RrWorld, id: number, ms?: number) =>
	waitFor(
		() => rrTicket(w, id).status === "done",
		`ticket ${id} done`,
		ms,
	).catch((e: Error) => {
		throw new Error(`${e.message}; events: ${doTexts(w, id)}`);
	});

/** One more commit on fox-sync's base, writing `<name>.txt`; the new tip. */
export async function doMoveBase(w: RrWorld, name: string) {
	const seed = join(w.dir, `seed-${DO_REPO}`);
	await writeFile(join(seed, `${name}.txt`), `${name}\n`);
	git(seed, "add", ".");
	git(seed, "commit", "-qm", `Add ${name}`);
	git(seed, "push", "-q", w.ups[DO_REPO], "main");
	return git(seed, "rev-parse", "HEAD");
}

/** The hub hands runner `to` a deploy of `commit` (again, with `job`); the job's id. */
export function doJob(
	w: RrWorld,
	to: RunnerId,
	from: RunnerId,
	ticket: number,
	commit: string,
	job: string = crypto.randomUUID(),
) {
	const frame: DeployJobFrame = {
		t: "deploy.job",
		job,
		ticket,
		repo: DO_REPO,
		commit,
		from,
	};
	assert.ok(w.relay.toRunner(to, frame), `${to} is connected`);
	return job;
}

/** Runner `on`'s final answer on `job`: whether it deployed, and its text. */
export const doAnswer = (w: RrWorld, on: RunnerId, job: string) =>
	waitFor(() => {
		const o = w.ops.find(
			(x) =>
				x.op === "deploy.state" &&
				x.from === on &&
				x.args.job === job &&
				typeof x.args.ok === "boolean",
		);
		return o && (o.args as { ok: boolean; text?: string });
	}, `${on} answers the deploy job`);

/** `on` refuses `job`, saying why, and no deploy script began. */
export async function doRefused(w: RrWorld, on: RunnerId, job: string) {
	const a = await doAnswer(w, on, job);
	assert.equal(a.ok, false, `${on} refuses: ${JSON.stringify(a)}`);
	assert.ok(a.text, "it says why");
	assert.deepEqual(await doRuns(w), [], "the deploy script did not run");
}

/**
 * A hub that changes the stored settings behind the owner's back: the
 * config's body (its signature stays), the row's deploy script with it.
 * Returns what puts the honest row back.
 */
export async function doTamper(
	w: RrWorld,
	change: { deploy?: string; deployOn?: RunnerId | null },
) {
	const { deploy = "", config } = w.repos.get(DO_REPO) ?? {};
	assert.ok(config, "the repo is signed");
	const body = { ...config.body };
	if (change.deploy !== undefined) body.deploy = change.deploy;
	if (change.deployOn === null) delete body.deployOn;
	else if (change.deployOn) body.deployOn = await doRunner(w, change.deployOn);
	const set = (deploy: string, c: typeof config) =>
		repoTamper(w, DO_REPO, { deploy, config: JSON.stringify(c) });
	set(body.deploy, { ...config, body });
	return () => set(deploy, config);
}

/** The newest signing time that runner has noted for the repo's settings. */
export const doNoted = async (w: RrWorld, id: RunnerId) =>
	(
		await readJson<Record<string, number>>(
			join(w.paths[id].stateDir, "deploys", "signed.json"),
		)
	)?.[DO_REPO];

/** The tampered script's marker: it would write this file. */
export const doEvil = (w: RrWorld) => {
	const file = join(w.dir, "evil-ran");
	return {
		script: `touch ${JSON.stringify(file)}\n`,
		ran: () => existsSync(file),
	};
};
