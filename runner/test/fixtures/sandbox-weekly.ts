/**
 * The weekly check in the FOX-316 world (`sandbox.ts`): a hub clock the test
 * moves, and settings signed by a device NOVA is paired with.
 */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	generateSigningKey,
	signWeeklyConfig,
	type WeeklyState,
} from "@fox/shared";
import { ownerHeaders } from "./access.ts";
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

/** One more device paired with NOVA; before the runner starts. */
export async function pairedKey(w: SandboxWorld) {
	const key = await generateSigningKey();
	const file = join(w.paths.nova.configDir, "devices.json");
	const devices = JSON.parse(await readFile(file, "utf8")) as object[];
	devices.push({ kid: key.kid, pub: key.pub, name: "pad", pairedAt: "x" });
	await writeFile(file, JSON.stringify(devices), { mode: 0o600 });
	return key;
}

/** The weekly check of `fox` on NOVA comes due: set some minutes ahead, then the clock moved past it. */
export async function weeklyDue(
	w: SandboxWorld,
	key: Awaited<ReturnType<typeof pairedKey>>,
	clock: ReturnType<typeof hubClock>["clock"],
) {
	const at = new Date(Math.ceil(clock.now() / MINUTE) * MINUTE + 10 * MINUTE);
	const two = (n: number) => String(n).padStart(2, "0");
	const config = await signWeeklyConfig(key, {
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
