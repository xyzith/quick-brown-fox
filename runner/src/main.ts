import { homedir } from "node:os";
import { join } from "node:path";
import { pair, terminalIo } from "./pair-cli.ts";
import { controlSocket, defaultPaths } from "./paths.ts";
import {
	backfillPoints,
	buildReport,
	defaultProjectsDir,
	formatReport,
	loadUsage,
	QuotaLog,
	readQuotaLog,
} from "./quota-log.ts";
import { Runner } from "./runner.ts";
import { DAILY_CLOUD_ENV, serveOptions } from "./serve-options.ts";
import {
	CONCEPT_USAGE,
	parseConceptArgs,
	parseRepoArgs,
	parseTicketArgs,
	parseWorkerArgs,
	REPO_USAGE,
	readStdin,
	TICKET_USAGE,
	ticketCall,
	WORKER_USAGE,
	workerCall,
} from "./worker-cli.ts";

/**
 * fox-runner serve         dial the hub and run sessions (the systemd unit
 *                          runs it; a bare fox-runner only prints usage)
 * fox-runner pair          open a pairing window on the running runner
 * fox-runner worker …      drive workers from a manager session (see worker-cli.ts)
 * fox-runner repo deploy propose …
 *                          propose a repo's deploy script (see worker-cli.ts)
 * fox-runner concept list|show|create|update|goal …
 *                          a discussion's concept, and reading the others (see worker-cli.ts)
 * fox-runner quota report [--backfill] [--projects DIR]…
 *                          quota calibration per 5-hour window (see quota-log.ts)
 *
 * serve reads (env, or FOX_RUNNER_CONFIG/env):
 *   HUB_URL                    wss://<hub host>/runner/ws
 *   CF_ACCESS_CLIENT_ID        Access service token for the runner app
 *   CF_ACCESS_CLIENT_SECRET
 *   CLAUDE_BIN                 default `claude`
 *   RUNNER_NAME                the name /admin's 核准 is prefilled with
 *                              (default the host name; the owner decides,
 *                              FOX-106)
 *   CLAUDE_CONFIG_DIR          this runner's own claude config dir (default
 *                              ~/.claude; FOX-107: a second runner on one
 *                              machine logged in to another account)
 *   RUNNER_REPO_ROOT           where the repo list's paths are (default ~)
 *   DAILY_CLOUD_URL, DAILY_CLOUD_TOKEN
 *                              this Claude cloud task's API trigger: it runs
 *                              the tests of the repos switched to the cloud
 *                              in the Repos tab
 */
const paths = defaultPaths();
const cmd = process.argv[2];

if (cmd === "pair") {
	const io = terminalIo();
	try {
		const ok = await pair(controlSocket(paths), io);
		process.exitCode = ok ? 0 : 1;
	} catch (e) {
		console.error((e as Error).message);
		process.exitCode = 1;
	} finally {
		io.close();
	}
} else if (cmd === "worker") {
	try {
		const { op, args } = await parseWorkerArgs(
			process.argv.slice(3),
			readStdin,
		);
		const result = await workerCall(
			controlSocket(paths),
			process.env.FOX_SESSION_TOKEN ?? "",
			op,
			args,
		);
		console.log(JSON.stringify(result));
	} catch (e) {
		console.error((e as Error).message);
		process.exitCode = 1;
	}
} else if (cmd === "ticket" || cmd === "repo" || cmd === "concept") {
	try {
		const parse = {
			ticket: parseTicketArgs,
			repo: parseRepoArgs,
			concept: parseConceptArgs,
		}[cmd];
		const { op, args } = await parse(process.argv.slice(3), readStdin);
		const result = await ticketCall(
			controlSocket(paths),
			process.env.FOX_SESSION_TOKEN ?? "",
			op,
			args,
		);
		console.log(JSON.stringify(result));
	} catch (e) {
		console.error((e as Error).message);
		process.exitCode = 1;
	}
} else if (cmd === "quota" && process.argv[3] === "report") {
	// This runner's CLAUDE_CONFIG_DIR (FOX-107) says where its transcripts are.
	try {
		process.loadEnvFile(`${paths.configDir}/env`);
	} catch {}
	const args = process.argv.slice(4);
	const dirs: string[] = [];
	for (let i = 0; i < args.length; i++)
		if (args[i] === "--projects" && args[i + 1]) dirs.push(args[++i] as string);
	const usage = await loadUsage(dirs.length ? dirs : [defaultProjectsDir()]);
	const logged = await readQuotaLog(new QuotaLog(paths.stateDir).path);
	const points = args.includes("--backfill")
		? [
				...(await backfillPoints(join(paths.stateDir, "sessions"), usage)),
				...logged,
			]
		: logged;
	console.log(formatReport(buildReport(points, usage)));
} else if (cmd === "serve") {
	// What the kernel and earlyoom call this process.
	process.title = "fox-runner";
	try {
		process.loadEnvFile(`${paths.configDir}/env`);
	} catch {}
	const options = serveOptions({ env: process.env, home: homedir() });
	// The runner's own (FOX-107), given to its claude children through
	// options.claude; nothing else it runs (ticket tests, deploys) gets them.
	delete process.env.CLAUDE_CONFIG_DIR;
	delete process.env.RUNNER_REPO_ROOT;
	for (const k of DAILY_CLOUD_ENV) delete process.env[k];
	const runner = new Runner({
		...options,
		// Non-zero: Restart=on-failure brings the new code up.
		onRestart: () => process.exit(75),
	});
	await runner.start();
	for (const sig of ["SIGINT", "SIGTERM"] as const)
		process.once(sig, () => {
			console.log(`${sig}: stopping (sessions finish their current turn)`);
			void runner.stop().then(() => process.exit(0));
		});
} else {
	console.error(
		`usage: fox-runner serve|pair|worker|ticket|repo|concept|quota report\n${WORKER_USAGE}\n${TICKET_USAGE}\n${REPO_USAGE}\n${CONCEPT_USAGE}`,
	);
	process.exitCode = 2;
}
