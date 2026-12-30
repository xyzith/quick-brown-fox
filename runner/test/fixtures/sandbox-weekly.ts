/**
 * The weekly check in the FOX-316 world (`sandbox.ts`): a hub clock the test
 * moves, and settings signed by a device NOVA is paired with.
 */
import assert from "node:assert/strict";
import { signWeeklyConfig, type WeeklyState } from "@fox/shared";
import { ownerHeaders } from "./access.ts";
import { finishDeviceKey } from "./finish-world.ts";
import type { SandboxWorld } from "./sandbox.ts";

const MINUTE = 60_000;

/** The hub's clock, ahead of this machine's by `skew`. */
export function hubClock() {
	const clock = { skew: 0, now: () => Date.now() + clock.skew };
	return { clock, hub: { now: clock.now, dailyMs: 100 } };
}

const headers = async () => ({
	...(await ownerHeaders()),
	"X-Fox": "1",
	"Content-Type": "application/json",
});

/** The weekly check of `fox` on NOVA comes due: set some minutes ahead, then the clock moved past it. */
export async function weeklyDue(
	w: SandboxWorld,
	clock: ReturnType<typeof hubClock>["clock"],
) {
	const at = new Date(Math.ceil(clock.now() / MINUTE) * MINUTE + 10 * MINUTE);
	const two = (n: number) => String(n).padStart(2, "0");
	const config = await signWeeklyConfig(finishDeviceKey(), {
		runner: "nova",
		day: at.getDay(),
		time: `${two(at.getHours())}:${two(at.getMinutes())}`,
		repos: ["fox"],
	});
	const res = await fetch(`${w.http}/admin/api/weekly`, {
		method: "PUT",
		headers: await headers(),
		body: JSON.stringify({ config }),
	});
	assert.equal(res.status, 200, await res.text());
	clock.skew = at.getTime() + 2000 - Date.now();
}

/** The last run of the check on `fox`, as the page gets it. */
export async function weeklyRun(w: SandboxWorld) {
	const res = await fetch(`${w.http}/admin/api/weekly`, {
		headers: await headers(),
	});
	const { runs } = (await res.json()) as WeeklyState;
	return runs.find((r) => r.repo === "fox");
}
