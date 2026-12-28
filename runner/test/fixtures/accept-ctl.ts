/**
 * FOX-214: a repo whose deploy script and .fox/ scripts note every run
 * in a control dir the test owns, and wait there when the test holds them.
 * Shared by e2e-accept-queue.test.ts and e2e-accept-check.test.ts, on the
 * worlds of finish-world.ts. Every script stops waiting once the control
 * dir is gone (`end`), so nothing outlives a failed test.
 */
import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FinishWorld } from "./finish-world.ts";
import { sleep } from "./util.ts";

/** Ticket `id`'s Accept failed notes, in order. */
export const acceptFailures = (w: FinishWorld, id: number) =>
	w.tickets
		.events(id)
		.map((e) => e.text)
		.filter((t) => t.startsWith("Accept failed: "));

/** One run of .fox/accept-check. */
export interface CheckRun {
	/** Where it ran, symlinks resolved. */
	cwd: string;
	/** The commit checked out there. */
	head: string;
	/** Whether worktree-setup's marker file was in its cwd. */
	installed: boolean;
}

/** What the seeded accept-check prints (stdout, then stderr) when left.txt meets right.txt. */
export const CHECK_SAYS = [
	"accept-check: left and right do not fit",
	"accept-check: 1 error",
];

/** The deploy script (in the hub's settings) of a repo seeded by an AcceptCtl. */
export const CTL_DEPLOY = "bash deploy-ctl.sh";

export class AcceptCtl {
	readonly dir: string;
	private constructor(dir: string) {
		this.dir = dir;
	}

	static async make() {
		return new AcceptCtl(
			await realpath(await mkdtemp(join(tmpdir(), "fox-fox214-ctl-"))),
		);
	}

	/**
	 * A `seed` for finishWorld. `holdDeploys`: a deploy waits for
	 * endDeploy(ticket), else it ends well at once. `setup` / `check`: with
	 * a .fox/worktree-setup that leaves a marker file / with a
	 * .fox/accept-check that fails only when left.txt and right.txt are
	 * both there.
	 */
	seed(o: { holdDeploys?: boolean; setup?: boolean; check?: boolean } = {}) {
		return async (work: string) => {
			await writeFile(join(work, "deploy-ctl.sh"), this.#deployScript(o));
			await mkdir(join(work, ".fox"));
			const script = (name: string, text: string) =>
				writeFile(join(work, ".fox", name), text, { mode: 0o755 });
			await script("README", "scripts\n");
			if (o.setup) await script("worktree-setup", this.setupScript());
			if (o.check) await script("accept-check", this.checkScript());
		};
	}

	#head = () => `#!/usr/bin/env bash\nctl=${JSON.stringify(this.dir)}\n`;

	#deployScript = (o: { holdDeploys?: boolean }) =>
		`${this.#head()}t=$FOX_TICKET
echo "$t" >> "$ctl/deploys"
${o.holdDeploys ? 'while [ -d "$ctl" ] && [ ! -e "$ctl/go-$t" ]; do sleep 0.05; done' : ""}
code=$(cat "$ctl/go-$t" 2>/dev/null || echo 0)
echo "deploy of $t ends with $code"
echo "$t" >> "$ctl/ended"
exit "$code"
`;

	/** A worktree-setup that notes its cwd, then runs `then` (default: leaves the marker). */
	setupScript = (then = "touch installed.txt") =>
		`${this.#head()}pwd -P >> "$ctl/setups"\n${then}\n`;

	/** An accept-check that notes its run, waits while held (run 1 only), then runs `then`. */
	checkScript = (
		then = `if [ -e left.txt ] && [ -e right.txt ]; then
	echo "${CHECK_SAYS[0]}"
	echo "${CHECK_SAYS[1]}" >&2
	exit 1
fi`,
	) =>
		`${this.#head()}n=$(( $(cat "$ctl/checks" 2>/dev/null | wc -l) + 1 ))
installed=no
[ -e installed.txt ] && installed=yes
printf '%s\\t%s\\t%s\\n' "$(pwd -P)" "$(git rev-parse HEAD)" "$installed" >> "$ctl/checks"
if [ "$n" = 1 ] && [ -e "$ctl/hold-check" ]; then
	while [ -d "$ctl" ] && [ ! -e "$ctl/check-go" ]; do sleep 0.05; done
fi
${then}
`;

	async #lines(file: string) {
		const text = await readFile(join(this.dir, file), "utf8").catch(() => "");
		return text.split("\n").filter(Boolean);
	}

	/** The tickets whose deploy started, in order. */
	deploys = async () => (await this.#lines("deploys")).map(Number);
	/** The tickets whose deploy ended, in order. */
	ended = async () => (await this.#lines("ended")).map(Number);
	/** Where worktree-setup ran, in order. */
	setups = () => this.#lines("setups");
	/** The runs of accept-check, in order. */
	checks = async (): Promise<CheckRun[]> =>
		(await this.#lines("checks")).map((l) => {
			const [cwd = "", head = "", installed] = l.split("\t");
			return { cwd, head, installed: installed === "yes" };
		});

	/** Ticket `id`'s (held) deploy ends with exit `code`; the file appears whole. */
	async endDeploy(id: number, code = 0) {
		const aside = join(this.dir, `.go-${id}`);
		await writeFile(aside, `${code}\n`);
		await rename(aside, join(this.dir, `go-${id}`));
	}

	/** The first accept-check waits until releaseCheck. */
	holdCheck = () => writeFile(join(this.dir, "hold-check"), "");
	releaseCheck = () => writeFile(join(this.dir, "check-go"), "");

	/** Lets every waiting script go (afterEach, before finishTeardown). */
	async end() {
		await rm(this.dir, { recursive: true, force: true, maxRetries: 5 });
		await sleep(300);
	}
}
