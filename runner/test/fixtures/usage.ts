/**
 * The small helpers FOX-98's usage tests share: token tuples, retried
 * assertions, the hub's /admin/api/usage.
 */
import type { PlannerUsage, Tokens } from "@fox/shared";
import { ownerHeaders } from "./access.ts";
import { sleep } from "./util.ts";

/** Tokens from a tuple: input, cacheWrite, cacheRead, output. */
export const tk = (
	input: number,
	cacheWrite: number,
	cacheRead: number,
	output: number,
): Tokens => ({ input, cacheWrite, cacheRead, output });

/** `a` and `b` within a millionth (sums of floats). */
export const nearUsd = (a: number | undefined, b: number) =>
	a !== undefined && Math.abs(a - b) < 1e-6;

/**
 * Runs `f` (assertions) until it passes; after `ms` the last failure is
 * thrown, so the message says what was seen.
 */
export async function eventually<T>(
	f: () => T | Promise<T>,
	ms = 15_000,
): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		try {
			return await f();
		} catch (e) {
			if (Date.now() > end) throw e;
			await sleep(50);
		}
	}
}

/** The hub's planner usage rows (GET /admin/api/usage, as the owner). */
export async function plannerUsageOf(http: string): Promise<PlannerUsage[]> {
	const r = await fetch(`${http}/admin/api/usage`, {
		headers: { ...(await ownerHeaders()), "X-Fox": "1" },
	});
	if (!r.ok) throw new Error(`GET /admin/api/usage: ${r.status}`);
	return ((await r.json()) as { planners: PlannerUsage[] }).planners;
}
