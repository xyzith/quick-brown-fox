/**
 * FOX-388 end to end: a deploy script that leaves a process running which
 * still holds the script's own stdout and stderr. Accept ends with the
 * script, by its exit code, and the process is left alone, its later writes
 * included. Each test its own hub and two runners (fixtures/deploy-on.ts).
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, before, test } from "node:test";
import type { RunnerId } from "@fox/shared";
import {
	doHandIn,
	doSettings,
	doTexts,
	doWorld,
} from "./fixtures/deploy-on.ts";
import {
	type RrWorld,
	rrSetup,
	rrTeardown,
	rrTicket,
} from "./fixtures/repo-runners.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

/** How soon after its script Accept has to end; the deploy's limit is 20 min. */
const SOON_MS = 15_000;
/** A test past this failed; afterEach then still kills what it left. */
const LIMIT = { timeout: 90_000 };
const ERROR = ["deploy error: the unit did not start", "deploy error: gave up"];

/** How the script starts the process: in a group of its own, or in the script's. */
const KINDS = { setsid: "setsid bash", plain: "bash" };
type Kind = keyof typeof KINDS;

let world: RrWorld | undefined;

before(() => rrSetup("fox-e2e-deploy-leftover-"));
afterEach(async () => {
	// First: while it holds the output, a pending Accept cannot end.
	if (world) await killLeftover(world);
	world = undefined;
	await rrTeardown();
});

const pidFile = (w: RrWorld) => join(w.dir, "left-pid");
const goFile = (w: RrWorld) => join(w.dir, "left-go");
const wroteFile = (w: RrWorld) => join(w.dir, "left-wrote");
const endedFile = (w: RrWorld) => join(w.dir, "script-ended");

const leftPid = async (w: RrWorld) =>
	Number(await readFile(pidFile(w), "utf8").catch(() => ""));

/** Whether a signal could be sent to `pid` (negative: to that group). */
function alive(pid: number) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function killLeftover(w: RrWorld) {
	const pid = await leftPid(w);
	if (!pid || !alive(pid)) return;
	process.kill(pid, "SIGKILL");
	await waitFor(() => !alive(pid), "the background process is gone");
}

/**
 * The process left behind: once `left-go` is there it writes to the stdout
 * and stderr it inherited, and notes `left-wrote` only if both writes
 * worked (/bin/echo fails or dies on a closed pipe, `set -e` then ends it).
 * It ends by itself after 3 minutes, should no cleanup ever run.
 */
const leftover = (w: RrWorld) => `set -e
echo $$ > ${JSON.stringify(pidFile(w))}
while [ ! -e ${JSON.stringify(goFile(w))} ]; do
	[ $SECONDS -lt 180 ]
	sleep 0.05
done
/bin/echo "left behind: stdout"
/bin/echo "left behind: stderr" >&2
touch ${JSON.stringify(wroteFile(w))}
while [ $SECONDS -lt 180 ]; do sleep 0.05; done
`;

/**
 * Accepts a ticket that ran on NOVA, deployed by NOVA or the runner
 * `deployOn`, with a script that leaves a process of `kind` and exits with
 * `code`; returns once the script has ended, before Accept need have.
 */
async function acceptLeaving(
	kind: Kind,
	o: { code?: number; deployOn?: RunnerId } = {},
) {
	const { code = 0, deployOn } = o;
	const { w, d } = await doWorld(deployOn);
	world = w;
	const bg = join(w.dir, "leftover.sh");
	await writeFile(bg, leftover(w));
	const says = code ? ERROR : ["first line", "last line of the script"];
	await doSettings(
		w,
		deployOn,
		`echo "${says[0]}"
${KINDS[kind]} ${JSON.stringify(bg)} &
while [ ! -s ${JSON.stringify(pidFile(w))} ]; do sleep 0.05; done
echo "${says[1]}" >&2
touch ${JSON.stringify(endedFile(w))}
exit ${code}
`,
	);
	const { id } = await doHandIn(w, "nova", "left");
	await d.accept(rrTicket(w, id));
	await waitFor(
		() => existsSync(endedFile(w)),
		"the deploy script ended",
	).catch((e: Error) => {
		throw new Error(`${e.message}; events: ${doTexts(w, id)}`);
	});
	const pid = await leftPid(w);
	assert.ok(alive(pid), "the background process runs");
	assert.equal(alive(-pid), kind === "setsid", "in a group of its own");
	const log = join(
		w.paths[deployOn ?? "nova"].stateDir,
		"deploys",
		`ticket-${id}.log`,
	);
	return { w, id, pid, log, says };
}

/** Accept ended (`over`) soon after the script did. */
const soon = (w: RrWorld, id: number, over: () => boolean) =>
	waitFor(over, "Accept ended", SOON_MS).catch(() => {
		throw new Error(
			`Accept still pending ${SOON_MS / 1000} s after the deploy script ended; ticket ${rrTicket(w, id).status}, events:\n${doTexts(w, id)}`,
		);
	});

/** The process was not killed, and can still write to what it inherited. */
async function leftAlone(w: RrWorld, pid: number) {
	// Were it killed or its output closed with the script, it shows by now.
	await sleep(500);
	assert.ok(alive(pid), "the background process still runs after Accept");
	await writeFile(goFile(w), "");
	await waitFor(
		() => existsSync(wroteFile(w)) || !alive(pid),
		"the background process writes or ends",
	);
	assert.ok(existsSync(wroteFile(w)), "its later writes did not end it");
	await sleep(200);
	assert.ok(alive(pid), "the background process runs on after writing");
}

async function logHas(log: string, says: string[]) {
	const text = await readFile(log, "utf8");
	for (const line of says) assert.ok(text.includes(line), `${line} in ${text}`);
}

async function deploysAndLeaves(kind: Kind, deployOn?: RunnerId) {
	const { w, id, pid, log, says } = await acceptLeaving(kind, { deployOn });
	await soon(w, id, () => rrTicket(w, id).status === "done");
	assert.match(
		doTexts(w, id),
		deployOn ? /, deployed on runner / : /, deployed$/m,
	);
	await logHas(log, says);
	await leftAlone(w, pid);
}

test(
	"the deploy script leaves a process in a group of its own (setsid) that holds its output, and exits 0: done and deployed soon after, the process runs on and can still write [FOX-388 AC1]",
	LIMIT,
	() => deploysAndLeaves("setsid"),
);

test(
	"the same on the runner Deploy on names: done and deployed there soon after the script, the process runs on and can still write [FOX-388 AC1]",
	LIMIT,
	() => deploysAndLeaves("setsid", "rho"),
);

test(
	"the deploy script leaves a plain & process that holds its output, and exits 0: done and deployed soon after, the process is not killed and can still write [FOX-388 AC2]",
	LIMIT,
	() => deploysAndLeaves("plain"),
);

test(
	"the deploy script leaves a process that holds its output, prints an error and exits 37: Accept fails soon after with that exit code and error, still in review [FOX-388 AC3]",
	LIMIT,
	async () => {
		const { w, id, pid, log, says } = await acceptLeaving("plain", {
			code: 37,
		});
		await soon(w, id, () => /Accept failed/.test(doTexts(w, id)));
		const text = doTexts(w, id);
		assert.match(text, /the deploy failed \(exit 37\b/);
		for (const line of says) assert.ok(text.includes(line), `${line}: ${text}`);
		assert.equal(rrTicket(w, id).status, "review");
		await logHas(log, says);
		await leftAlone(w, pid);
	},
);
