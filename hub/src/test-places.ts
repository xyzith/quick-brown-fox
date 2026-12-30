import type { Repo, RepoTests, TestPlace } from "@fox/shared";
import type { DailyTimer } from "./daily.ts";
import type { TestJobs } from "./test-jobs.ts";

const NO_CLOUD =
	"Not in the cloud: no online runner has a cloud task (DAILY_CLOUD_URL and DAILY_CLOUD_TOKEN in a runner's env file)";

/**
 * The Tests tab's table: where each repo's tests would run now, as the daily
 * timer and the test queue decide it themselves.
 */
export function testPlaces(o: {
	repos: readonly Repo[];
	/** The owner switched the repo to the Claude cloud. */
	cloud: (repo: string) => boolean;
	timer: DailyTimer;
	jobs: TestJobs;
}): RepoTests[] {
	return o.repos.map(({ name }) => {
		const cloud = o.cloud(name);
		const e2e = o.jobs.place("e2e", name);
		// Ticket e2e always goes to the cloud when any runner can send it.
		const stuck = cloud && e2e.cloud === undefined;
		const place = (p: TestPlace): TestPlace =>
			stuck ? { ...p, why: p.why ? `${NO_CLOUD}. ${p.why}` : NO_CLOUD } : p;
		return {
			repo: name,
			cloud,
			daily: place(o.timer.place(name)),
			e2e: place(e2e),
			unit: o.jobs.place("unit", name),
		};
	});
}
