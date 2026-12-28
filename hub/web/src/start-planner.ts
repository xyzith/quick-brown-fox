import type { DeviceConn } from "../../../shared/src/index.ts";

/**
 * Starts a planner for something the hub ties it to, a follow-up (FOX-32) or
 * a failed daily test (FOX-245), and returns its session id. `bind` tells
 * the hub which session it is; if the hub will not have it, the runner
 * interrupts and closes the planner, and the error says so. `what` names the
 * thing in that error.
 */
export async function startPlanner(
	conn: DeviceConn,
	start: { cwd: string; prompt: string; title: string },
	what: string,
	bind: (session: string) => Promise<unknown>,
): Promise<string> {
	const { sessionId } = await conn
		.request<{ sessionId: string }, "session.create">("session.create", {
			...start,
			planner: true,
		})
		.catch((e: Error & { code?: string }) => {
			// No ack: the runner may have started it anyway.
			throw e.code === "timeout"
				? new Error(
						`${e.message} (a planner may have started: look in Chat, close it if so, then try again)`,
					)
				: e;
		});
	try {
		// No answer (network, 5xx): the hub may have stored it; the same
		// request again is a no-op then.
		await bind(sessionId).catch((e: Error & { status?: number }) => {
			if (e.status !== undefined && e.status < 500) throw e;
			return bind(sessionId);
		});
	} catch (e) {
		await conn
			.request("session.close", { sessionId, interrupt: true })
			.catch(() => {});
		throw new Error(
			`${(e as Error).message} (the planner just started, ${sessionId.slice(0, 8)}, was not bound to ${what}: interrupted and closed)`,
		);
	}
	return sessionId;
}
