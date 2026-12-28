/**
 * FOX-230 helpers: what the fake Grok CLI says its account has used this
 * week (fake-grok.mjs, `agent --no-leader stdio`), and what it was asked.
 */
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { RunnerId } from "@fox/shared";
import type { DeviceClient } from "../../src/devtools/device.ts";
import type { RunnerOptions } from "../../src/runner.ts";
import { writePrivate } from "../../src/store.ts";
import { agentApi, agentPut } from "./agents.ts";
import type { FinishWorld } from "./finish-world.ts";
import { grokAgent, grokHome, grokRunner } from "./grok.ts";
import { jsonLines } from "./turns.ts";
import { waitFor } from "./util.ts";

/** A runner that reads its agents' usage every 300 ms (claude's option). */
export const USAGE_OFTEN: Partial<RunnerOptions> = { quotaProbeIdleMs: 300 };

const HOUR = 3_600_000;
/** The week ends in 3 days, 4 hours and a half: "3d4h" for the whole test. */
export const weekEnd = Date.now() + (3 * 24 + 4) * HOUR + HOUR / 2;

/**
 * What the CLI under `home` answers from now on: a week's use in percent, a
 * refused login, or that it has no such method.
 */
export async function grokBilling(
	home: string,
	say: number | "rejected" | "no method",
) {
	const file = join(home, "fake-billing.json");
	if (say === "no method") return rm(file, { force: true });
	const body =
		say === "rejected"
			? { rejected: true }
			: {
					percent: say,
					start: new Date(weekEnd - 7 * 24 * HOUR).toISOString(),
					end: new Date(weekEnd).toISOString(),
					tier: "SuperGrok",
				};
	// The CLI may be reading it.
	await writePrivate(file, JSON.stringify(body));
}

/** The ACP methods the CLI under `home` was sent, in order. */
export async function acpMethods(home: string): Promise<string[]> {
	const raw = await readFile(join(home, "fake-acp.jsonl"), "utf8").catch(
		() => "",
	);
	// The last line may be half written.
	return (
		jsonLines(raw.slice(0, raw.lastIndexOf("\n") + 1)) as { method: string }[]
	).map((m) => m.method);
}

/** Two more readings of the usage under `home` have been asked for. */
export async function readAgain(home: string) {
	const asked = async () =>
		(await acpMethods(home)).filter((m) => m === "_x.ai/billing").length;
	const before = await asked();
	await waitFor(
		async () => (await asked()) >= before + 2,
		"the runner reads the usage twice more",
		8000,
	);
}

/** `role` with the fake Grok CLI, read often, and a Grok agent `used` percent into its week. */
export async function usageRunner(
	w: FinishWorld,
	role: RunnerId,
	used: number | "no method",
	user = `user-${role}`,
): Promise<{ d: DeviceClient; agent: string; home: string }> {
	const { d } = await grokRunner(w, role, USAGE_OFTEN);
	await agentPut(w.http, role, "claude", { tickets: false });
	const agent = await grokAgent(w, d, role, {
		user_id: user,
		email: "g@example.com",
	});
	const home = grokHome(w, role, agent);
	await grokBilling(home, used);
	return { d, agent, home };
}

/** Sets the owner's agent order from "runner/agent" names. */
export async function setAgentOrder(w: FinishWorld, places: string[]) {
	const order = places.map((p) => {
		const [runner, agent] = p.split("/");
		return { runner, agent };
	});
	const r = await agentApi(w.http, "PUT", "/runners/agent-order", { order });
	if (r.status !== 200) throw new Error(`agent-order: ${r.json.error}`);
}
