import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ErrorStops } from "../src/runner/error-stops.ts";
import type { Runner } from "../src/runner.ts";

/** ErrorStops of a runner whose claude never starts, and what it did. */
function stops(o: { worker?: true; continued?: true; preparing?: true } = {}) {
	const did: string[] = [];
	const meta: { unsent?: string; continued?: boolean } = {
		continued: o.continued,
	};
	const sessions = {
		authorizedTicketSession: async () =>
			o.worker ? undefined : { ticket: 1, authorization: "a" },
		ticketSession: async () => "s",
		mayContinue: async () => !meta.continued,
		keepUnsent: async (_: string, text: string) => {
			meta.unsent = text;
			return true;
		},
		unsentOf: async () => meta.unsent,
		send: async (
			_: string,
			text: string,
			_uuid: undefined,
			_images: undefined,
			{ once }: { once?: boolean },
		) => {
			if (once) meta.continued = true;
			did.push(`send ${text}`);
			throw new Error("second reason");
		},
		markStopped: async (_: string, reason: string) => {
			did.push(`mark ${reason}`);
			return {};
		},
	};
	const r = {
		id: "r",
		o: { startRetryMs: 20 },
		sessions,
		used: { has: () => true },
		testJobs: { testWaits: { ids: [] } },
		starts: { startIdle: Promise.resolve() },
		shutdown: { preparing: o.preparing === true },
		whenHub: (f: () => unknown) => f(),
		show: async () => ({ ticket: { status: "running", ranOn: "r" } }),
		log: () => {},
		broadcast: async () => {},
		runnerNote: async () => {},
	};
	return { stops: new ErrorStops(r as unknown as Runner), did, meta };
}

const afterNotSent = async (s: ReturnType<typeof stops>) => {
	s.stops.notSent("s", "go on", "no claude");
	await sleep(150);
	return s.did;
};

test("a ticket session gets the same message once more, then the mark (FOX-370)", async () => {
	assert.deepEqual(await afterNotSent(stops()), [
		"send go on",
		"mark no claude",
	]);
});

test("a worker, or one that went on already, is marked with no retry (FOX-370)", async () => {
	assert.deepEqual(await afterNotSent(stops({ worker: true })), [
		"mark no claude",
	]);
	assert.deepEqual(await afterNotSent(stops({ continued: true })), [
		"mark no claude",
	]);
});

test("while preparing to shut down it is marked only, its message kept (FOX-370)", async () => {
	const s = stops({ preparing: true });
	assert.deepEqual(await afterNotSent(s), ["mark no claude"]);
	assert.deepEqual(s.meta, { unsent: "go on", continued: undefined });
});

test("a turn that began before the retry leaves nothing to do (FOX-370)", async () => {
	const s = stops();
	s.stops.notSent("s", "go on", "no claude");
	await sleep(5);
	s.meta.unsent = undefined;
	await sleep(100);
	assert.deepEqual(s.did, []);
});

/** ErrorStops told that claude did not open after the setup; `show` is what the hub says at each look. */
function unopened(o: {
	show?: { status: string; ranOn: string }[];
	current?: string;
	opens?: boolean;
	shutdown?: { preparing: boolean };
}) {
	const did: string[] = [];
	const shows = [...(o.show ?? [])];
	const r = {
		id: "r",
		o: { startRetryMs: 20 },
		sessions: {
			authorizedTicketSession: async () => ({
				ticket: 1,
				authorization: "a",
				startText: "typed",
			}),
			ticketSession: async () => o.current ?? "s",
		},
		used: { has: () => true },
		starts: { startIdle: Promise.resolve() },
		shutdown: o.shutdown ?? { preparing: false },
		whenHub: (f: () => unknown) => f(),
		show: async () => ({
			ticket: shows.shift() ?? { status: "running", ranOn: "r" },
		}),
		ticketCall: async (
			_: number,
			__: string,
			op: string,
			args: { reason: string; text?: string },
		) => {
			did.push(`${op} ${/second reason/.exec(args.reason)}, ${args.text}`);
		},
		log: () => {},
		runnerNote: async () => {
			did.push("note");
		},
	};
	new ErrorStops(r as unknown as Runner).notOpened(
		"s",
		"first reason",
		async () => {
			did.push("open");
			if (!o.opens) throw new Error("second reason");
			return true;
		},
	);
	return did;
}

test("claude not opened after the setup: once more, then a note or a refusal with the reason and what the owner typed (FOX-396)", async () => {
	const fails = unopened({});
	const opens = unopened({ opens: true });
	await sleep(150);
	assert.deepEqual(fails, ["open", "refuse second reason, typed"]);
	assert.deepEqual(opens, ["open", "note"]);
});

test("a ticket cancelled or moved away by the second try gets no claude and no blocker (FOX-396)", async () => {
	const gone = [
		unopened({ show: [{ status: "cancelled", ranOn: "r" }] }),
		unopened({ show: [{ status: "running", ranOn: "other" }] }),
		unopened({ current: "newer" }),
	];
	const duringTry = unopened({
		show: [
			{ status: "running", ranOn: "r" },
			{ status: "cancelled", ranOn: "r" },
		],
	});
	await sleep(150);
	assert.deepEqual(gone, [[], [], []]);
	assert.deepEqual(duringTry, ["open"]);
});

test("while preparing to shut down the second try waits (FOX-396)", async () => {
	const shutdown = { preparing: true };
	const did = unopened({ shutdown, opens: true });
	await sleep(100);
	assert.deepEqual(did, []);
	shutdown.preparing = false;
	await sleep(150);
	assert.deepEqual(did, ["open", "note"]);
});
