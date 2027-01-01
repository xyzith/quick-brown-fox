import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import type { Ticket, TicketAuthorization, TicketEvent } from "@fox/shared";
import { conflictBackText, mergedText } from "../src/accept.ts";
import {
	comeBackBrief,
	conflictComeBack,
	runTests,
	ticketBrief,
} from "../src/ticket-run.ts";
import { parseRepoArgs, parseTicketArgs } from "../src/worker-cli.ts";
import { emptyHomeSandbox } from "./fixtures/box.ts";

const stdin = async () => "from stdin";
let tmp: string | undefined;
after(() => (tmp ? rm(tmp, { recursive: true, force: true }) : undefined));

describe("parseTicketArgs", () => {
	test("a draft's booking goes with its reason (FOX-196)", async () => {
		assert.deepEqual(
			await parseTicketArgs(
				[
					"draft",
					"update",
					"7",
					"--booking",
					"4.2",
					"--booking-reason",
					"touches every page",
				],
				stdin,
			),
			{
				op: "draft.update",
				args: { id: 7, booking: 4.2, bookingReason: "touches every page" },
			},
		);
		const bad = (...flags: string[]) =>
			parseTicketArgs(["draft", "update", "7", ...flags], stdin);
		await assert.rejects(bad("--booking", "4"), /go together/);
		await assert.rejects(bad("--booking-reason", "r"), /go together/);
		for (const v of ["0", "x"])
			await assert.rejects(
				bad("--booking", v, "--booking-reason", "r"),
				/a number above 0/,
			);
	});

	test("a blocker refuses the files a glob leaves after --image (FOX-176)", async () => {
		await assert.rejects(
			parseTicketArgs(
				["blocker", "--where", "W", "--need", "N", "--image", "1.png", "2.png"],
				stdin,
			),
			/unknown argument 2\.png \(repeat --image/,
		);
	});

	test("a blocker's --image repeats, in order, as absolute paths (FOX-176)", async () => {
		assert.deepEqual(
			await parseTicketArgs(
				[
					...["blocker", "--where", "W", "--need", "N"],
					...["--image", "/a/2.png", "--image", "b.svg"],
				],
				stdin,
			),
			{
				op: "blocker",
				args: {
					where: "W",
					need: "N",
					images: ["/a/2.png", join(process.cwd(), "b.svg")],
				},
			},
		);
		await assert.rejects(
			parseTicketArgs(["progress", "--image", "a.png"], stdin),
		);
	});

	test("a blocker's --compare goes after every --image and needs one (FOX-218)", async () => {
		const base = ["blocker", "--where", "W", "--need", "N"];
		assert.deepEqual(
			await parseTicketArgs(
				[...base, "--compare", "/a/now.png", "--image", "/a/1.png"],
				stdin,
			),
			{
				op: "blocker",
				args: {
					where: "W",
					need: "N",
					images: ["/a/1.png", "/a/now.png"],
					comparisons: 1,
				},
			},
		);
		await assert.rejects(
			parseTicketArgs([...base, "--compare", "/a/now.png"], stdin),
			/--compare needs an --image/,
		);
	});

	test("a blocker's --resource takes the --image flags after it (FOX-292)", async () => {
		const { args } = await parseTicketArgs(
			[
				...["blocker", "--where", "W", "--need", "N"],
				...["--resource", "Lamp", "--image", "/a/1.png", "--image", "/a/2.png"],
				...["--compare", "/a/now.png"],
				...["--resource", "Clock", "--image", "/a/3.png:80,/a/4.png:120"],
			],
			stdin,
		);
		assert.deepEqual(args, {
			where: "W",
			need: "N",
			images: [
				"/a/1.png",
				"/a/2.png",
				// An animation is one of its resource's images (FOX-293).
				[
					{ file: "/a/3.png", ms: 80 },
					{ file: "/a/4.png", ms: 120 },
				],
				"/a/now.png",
			],
			comparisons: 1,
			resources: [
				{ name: "Lamp", images: 2 },
				{ name: "Clock", images: 1 },
			],
		});
	});

	test("FILE:MS,FILE:MS makes one animation of its cells (FOX-293)", async () => {
		const base = ["blocker", "--where", "W", "--need", "N"];
		const parsed = await parseTicketArgs(
			[
				...base,
				"--image",
				"/a/1.png:80,/a/2.png:120",
				"--image",
				"/a/still.png",
				"--compare",
				"/a/3.png:50,/a/4.png:60",
			],
			stdin,
		);
		assert.deepEqual(parsed.args.images, [
			[
				{ file: "/a/1.png", ms: 80 },
				{ file: "/a/2.png", ms: 120 },
			],
			"/a/still.png",
			[
				{ file: "/a/3.png", ms: 50 },
				{ file: "/a/4.png", ms: 60 },
			],
		]);
		assert.equal(parsed.args.comparisons, 1);
		for (const [value, why] of [
			["/a/1.png:80,/a/2.png", /every cell of an animation needs its time/],
			["/a/1.png:80", /at least 2 cells/],
			["/a/1.png:80,/a/2.png:0", /whole number of ms/],
		] as const)
			await assert.rejects(
				parseTicketArgs([...base, "--image", value], stdin),
				why,
			);
	});

	test("ops and flags", async () => {
		assert.deepEqual(await parseTicketArgs(["show"], stdin), {
			op: "show",
			args: {},
		});
		assert.deepEqual(await parseTicketArgs(["progress", "-"], stdin), {
			op: "progress",
			args: { text: "from stdin" },
		});
		assert.deepEqual(
			await parseTicketArgs(
				["decision", "--what", "W", "--irreversible", "--why", "-"],
				stdin,
			),
			{
				op: "decision",
				args: { what: "W", why: "from stdin", reversible: false },
			},
		);
		assert.deepEqual(
			await parseTicketArgs(["blocker", "--where", "x", "--need", "y"], stdin),
			{ op: "blocker", args: { where: "x", need: "y" } },
		);
		assert.deepEqual(
			await parseTicketArgs(
				["status", "review", "--subject", "add x", "--note", "n"],
				stdin,
			),
			{ op: "status", args: { status: "review", subject: "add x", note: "n" } },
		);
		assert.deepEqual(await parseTicketArgs(["test", "e2e"], stdin), {
			op: "test",
			args: { kind: "e2e" },
		});
		assert.deepEqual(
			await parseTicketArgs(["test", "unit", "--worker", "W"], stdin),
			{ op: "test", args: { kind: "unit", worker: "W" } },
		);
		await assert.rejects(
			parseTicketArgs(["decision", "--what", "W"], stdin),
			/--why/,
		);
		await assert.rejects(
			parseTicketArgs(["status", "done"], stdin),
			/running\|review/,
		);
		await assert.rejects(parseTicketArgs(["test", "perf"], stdin), /unit\|e2e/);
		// FOX-122: a job past ticket test's wait.
		assert.deepEqual(await parseTicketArgs(["test", "wait", "J"], stdin), {
			op: "test.wait",
			args: { job: "J" },
		});
		assert.deepEqual(
			await parseTicketArgs(
				["test", "e2e", "--file", "a.test.ts", "--file", "b.e2e.ts"],
				stdin,
			),
			{ op: "test", args: { kind: "e2e", files: ["a.test.ts", "b.e2e.ts"] } },
		);
		await assert.rejects(
			parseTicketArgs(["test", "unit", "--file", "a.test.ts"], stdin),
			/--file is for ticket test e2e/,
		);
		await assert.rejects(
			parseTicketArgs(["progress", "x", "--file", "a"], stdin),
			/--file is for ticket test e2e/,
		);
		// FOX-179: the RED run of a feature ticket.
		assert.deepEqual(
			await parseTicketArgs(
				["test", "e2e", "--red", "--file", "a.test.ts"],
				stdin,
			),
			{ op: "test", args: { kind: "e2e", red: true, files: ["a.test.ts"] } },
		);
		await assert.rejects(
			parseTicketArgs(["test", "unit", "--red"], stdin),
			/--red is for ticket test e2e/,
		);
		assert.deepEqual(
			await parseTicketArgs(
				[
					...["followup", "--title", "T", "--note", "-"],
					...["--severity", "severe", "--effect", "E", "--kind", "unfinished"],
				],
				stdin,
			),
			{
				op: "followup",
				args: {
					title: "T",
					note: "from stdin",
					severity: "severe",
					effect: "E",
					kind: "unfinished",
				},
			},
		);
		assert.deepEqual(
			await parseTicketArgs(
				[
					...["followup", "--title", "T", "--note", "N"],
					...["--severity", "later", "--effect", "E"],
				],
				stdin,
			),
			{
				op: "followup",
				args: { title: "T", note: "N", severity: "later", effect: "E" },
			},
		);
		await assert.rejects(
			parseTicketArgs(["followup", "--title", "T"], stdin),
			/--note/,
		);
		await assert.rejects(
			parseTicketArgs(
				[
					...["followup", "--title", "T", "--note", "N"],
					...["--severity", "later", "--effect", "E", "--kind", "x"],
				],
				stdin,
			),
			/existing\|unfinished/,
		);
		assert.deepEqual(
			await parseTicketArgs(
				["manual", "--title", "T", "--note", "N", "--when", "after"],
				stdin,
			),
			{ op: "manual", args: { title: "T", note: "N", when: "after" } },
		);
		assert.deepEqual(
			await parseTicketArgs(["manual", "--title", "T", "--note", "N"], stdin),
			{ op: "manual", args: { title: "T", note: "N" } },
		);
		// FOX-319: a session that drafts tickets names the ticket.
		assert.deepEqual(
			await parseTicketArgs(
				["manual", "FOX-7", "--title", "T", "--note", "N"],
				stdin,
			),
			{ op: "manual", args: { id: 7, title: "T", note: "N" } },
		);
		for (const bad of [["x"], ["7", "8"]])
			await assert.rejects(
				parseTicketArgs(
					["manual", ...bad, "--title", "T", "--note", "N"],
					stdin,
				),
				/N is a ticket id/,
			);
		await assert.rejects(
			parseTicketArgs(
				["manual", "--title", "T", "--note", "N", "--when", "soon"],
				stdin,
			),
			/before\|after/,
		);
		await assert.rejects(parseTicketArgs(["nope"], stdin), /unknown ticket/);
	});
});

describe("parseTicketArgs: draft", () => {
	const json = (o: unknown) => async () => JSON.stringify(o);
	test("create from flags, criteria repeated", async () => {
		assert.deepEqual(
			await parseTicketArgs(
				[
					"draft",
					"create",
					"--title",
					"T",
					"--story",
					"-",
					"--criterion",
					"Given a, Then b",
					"--criterion",
					"Given c, Then d",
					"--weight",
					"heavy",
				],
				stdin,
			),
			{
				op: "draft.create",
				args: {
					title: "T",
					story: "from stdin",
					acceptance: ["Given a, Then b", "Given c, Then d"],
					weight: "heavy",
				},
			},
		);
	});

	test("--depends-on N (repeatable, comma lists, #N) or JSON dependsOn; none clears; bad ids refused", async () => {
		assert.deepEqual(
			await parseTicketArgs(
				["draft", "create", "--depends-on", "7", "--depends-on", "#8, 7"],
				stdin,
			),
			{ op: "draft.create", args: { dependsOn: [7, 8] } },
		);
		assert.deepEqual(
			await parseTicketArgs(
				["draft", "update", "3", "--depends-on", "none"],
				stdin,
			),
			{ op: "draft.update", args: { id: 3, dependsOn: [] } },
		);
		assert.deepEqual(
			await parseTicketArgs(
				["draft", "create", "-"],
				json({ title: "T", dependsOn: [7] }),
			),
			{ op: "draft.create", args: { title: "T", dependsOn: [7] } },
		);
		await assert.rejects(
			parseTicketArgs(["draft", "create", "--depends-on", "x"], stdin),
			/--depends-on N/,
		);
		await assert.rejects(
			parseTicketArgs(["draft", "create", "--dependsOn", "7"], stdin),
			/unknown argument/,
		);
	});

	test("--image N (repeatable, comma lists) or JSON image; none clears; not a number refused (FOX-97)", async () => {
		assert.deepEqual(
			await parseTicketArgs(
				["draft", "create", "--image", "1", "--image", "3, 2"],
				stdin,
			),
			{ op: "draft.create", args: { image: [1, 3, 2] } },
		);
		assert.deepEqual(
			await parseTicketArgs(["draft", "update", "3", "--image", "none"], stdin),
			{ op: "draft.update", args: { id: 3, image: [] } },
		);
		assert.deepEqual(
			await parseTicketArgs(["draft", "create", "-"], json({ image: [2] })),
			{ op: "draft.create", args: { image: [2] } },
		);
		for (const bad of ["0", "x", "1.5"])
			await assert.rejects(
				parseTicketArgs(["draft", "create", "--image", bad], stdin),
				/--image N/,
			);
	});

	test("priority is optional, from a flag or JSON; anything but low|medium|high is refused", async () => {
		assert.deepEqual(
			await parseTicketArgs(
				["draft", "update", "7", "--priority", "high"],
				stdin,
			),
			{ op: "draft.update", args: { id: 7, priority: "high" } },
		);
		assert.deepEqual(
			await parseTicketArgs(
				["draft", "create", "-"],
				json({ title: "T", story: "S", acceptance: [], priority: "low" }),
			),
			{
				op: "draft.create",
				args: { title: "T", story: "S", acceptance: [], priority: "low" },
			},
		);
		await assert.rejects(
			parseTicketArgs(["draft", "create", "--priority", "urgent"], stdin),
			/--priority low\|medium\|high/,
		);
		await assert.rejects(
			parseTicketArgs(["draft", "update", "7", "-"], json({ priority: 1 })),
			/--priority/,
		);
	});

	test("create / update from JSON on stdin", async () => {
		const spec = {
			title: "T",
			repo: "/r",
			story: "S",
			acceptance: ["A"],
			weight: "light",
			status: "ready",
		};
		assert.deepEqual(
			await parseTicketArgs(["draft", "create", "-"], json(spec)),
			{
				op: "draft.create",
				args: {
					title: "T",
					repo: "/r",
					story: "S",
					acceptance: ["A"],
					weight: "light",
				},
			},
		);
		assert.deepEqual(
			await parseTicketArgs(
				["draft", "update", "7", "-"],
				json({ story: "S2" }),
			),
			{ op: "draft.update", args: { id: 7, story: "S2" } },
		);
		assert.deepEqual(
			await parseTicketArgs(["draft", "update", "7", "--title", "U"], stdin),
			{ op: "draft.update", args: { id: 7, title: "U" } },
		);
		await assert.rejects(
			parseTicketArgs(["draft", "create", "-"], async () => "[1]"),
			/JSON object/,
		);
		await assert.rejects(
			parseTicketArgs(["draft", "create", "-"], async () => "{"),
			/JSON object/,
		);
		await assert.rejects(
			parseTicketArgs(["draft", "update", "x", "--title", "U"], stdin),
			/ticket id/,
		);
		await assert.rejects(
			parseTicketArgs(["draft", "update", "7"], stdin),
			/nothing to update/,
		);
		await assert.rejects(
			parseTicketArgs(["draft", "create", "--weight", "huge"], stdin),
			/light\|heavy/,
		);
		await assert.rejects(
			parseTicketArgs(["draft", "nope"], stdin),
			/draft create\|update/,
		);
	});
});

describe("runTests", () => {
	const box = emptyHomeSandbox();

	test("runs .fox/test-<kind> from the repo top and counts its output", async () => {
		tmp = await mkdtemp(join(tmpdir(), "fox-tests-"));
		await mkdir(join(tmp, ".fox"));
		await mkdir(join(tmp, "sub"));
		execFileSync("git", ["-C", tmp, "init", "-q"]);
		await writeFile(
			join(tmp, ".fox", "test-unit"),
			'test -d .fox || exit 9\necho "# pass 4"\necho "# fail 0"\necho "token=$FOX_SESSION_TOKEN"\n',
		);
		process.env.FOX_SESSION_TOKEN = "leak";
		try {
			const r = await runTests(box, join(tmp, "sub"), "unit", 3);
			assert.deepEqual(
				{ pass: r.pass, fail: r.fail, ok: r.ok },
				{ pass: 4, fail: 0, ok: true },
			);
			assert.match(r.tail, /token=\n/);
		} finally {
			delete process.env.FOX_SESSION_TOKEN;
		}
		await assert.rejects(runTests(box, tmp, "e2e", 3), /no .fox\/test-e2e/);
	});

	test("files: checked against the script's --list, then passed to it (FOX-72)", async () => {
		const dir = await mkdtemp(join(tmpdir(), "fox-tests-"));
		await mkdir(join(dir, ".fox"));
		await mkdir(join(dir, "t"));
		execFileSync("git", ["-C", dir, "init", "-q"]);
		for (const f of ["a.test.ts", "b.test.ts", "off.ts"])
			await writeFile(join(dir, "t", f), "");
		await writeFile(
			join(dir, ".fox", "test-e2e"),
			'if [ "$1" = --list ]; then printf "t/a.test.ts\\nt/b.test.ts\\n"; exit 0; fi\necho "ran:$*"\necho "# pass $#"\n',
		);
		const r = await runTests(box, dir, "e2e", 3, {
			files: ["./t/a.test.ts", "t/a.test.ts", "t/b.test.ts"],
		});
		assert.deepEqual(r.files, ["t/a.test.ts", "t/b.test.ts"]);
		assert.match(r.tail, /ran:t\/a.test.ts t\/b.test.ts\n/);
		assert.equal(r.pass, 2);
		assert.equal((await runTests(box, dir, "e2e", 3)).files, undefined);
		await assert.rejects(
			runTests(box, dir, "e2e", 3, { files: ["t/nope.ts"] }),
			/--file t\/nope.ts: does not exist/,
		);
		await assert.rejects(
			runTests(box, dir, "e2e", 3, { files: ["t/a.test.ts", "t/off.ts"] }),
			/--file t\/off.ts: not on the e2e list/,
		);
		await assert.rejects(
			runTests(box, dir, "e2e", 3, { files: ["../x"] }),
			/relative to the repo root/,
		);
		await assert.rejects(
			runTests(box, dir, "unit", 3, { files: ["t/a.test.ts"] }),
			/only e2e/,
		);
		// A script that does not know --list is refused, not read as a list.
		await writeFile(join(dir, ".fox", "test-e2e"), "echo '# pass 9'\nexit 1\n");
		await assert.rejects(
			runTests(box, dir, "e2e", 3, { files: ["t/a.test.ts"] }),
			/--list failed.*file arguments/,
		);
		await rm(dir, { recursive: true, force: true });
	});

	const T = (over: Partial<Ticket> = {}): Ticket => ({
		id: 3,
		title: "T",
		repo: "/r",
		story: "S",
		acceptance: [{ id: "AC1", text: "x", e2e: "pending" }],
		status: "ready",
		weight: "light",
		priority: "medium",
		decisions: [],
		followups: [],
		manualSteps: [],
		tests: {},
		sessions: [],
		createdAt: "",
		updatedAt: "",
		...over,
	});
	const auth = (body: Partial<TicketAuthorization["body"]> = {}) =>
		({
			v: 1,
			id: "a",
			ts: 0,
			from: "k",
			type: "ticket.authorize",
			body: { v: 1, ticket: 3, specHash: "h", ...body },
			sig: "",
		}) as TicketAuthorization;

	const ev = (by: string, kind: TicketEvent["kind"], text: string) =>
		({ at: "", by, kind, text }) as TicketEvent;
	const conflicted = [
		ev("s", "status", "running → review: done"),
		ev(
			"runner",
			"progress",
			"驗收失敗：merge 進 main 有衝突，已取消（沒有改到任何東西）：x",
		),
		ev("user", "status", "review → ready"),
	];

	test("conflictComeBack: only a plain 退回重做 after a 驗收 that failed on a conflict since the last hand-in (#33)", () => {
		assert.equal(conflictComeBack(conflicted, auth()), true);
		// What 開工 sends with an empty 補充指示 is no prompt; anything else is.
		assert.equal(conflictComeBack(conflicted, auth(), "Start."), true);
		assert.equal(conflictComeBack(conflicted, auth(), "也修 Y"), false);
		// An owner note when sending it back: new work, the whole flow.
		assert.equal(
			conflictComeBack(conflicted, auth({ prompt: "也改 X" })),
			false,
		);
		const swap = (i: number, e: TicketEvent) =>
			conflicted.map((x, j) => (j === i ? e : x));
		// Sent back by an overruled decision, or no failure since the hand-in.
		assert.equal(
			conflictComeBack(
				swap(2, ev("user", "status", "review → ready: D1 overruled")),
				auth(),
			),
			false,
		);
		assert.equal(
			conflictComeBack(
				swap(1, ev("runner", "progress", "驗收失敗：工作目錄有未提交的變更")),
				auth(),
			),
			false,
		);
		assert.equal(
			conflictComeBack(
				swap(1, ev("s", "progress", "驗收失敗：merge 進 main 有衝突，已取消")),
				auth(),
			),
			false,
		);
		// A conflict on an earlier hand-in does not count for this one.
		assert.equal(
			conflictComeBack(
				[
					...conflicted.slice(0, 2),
					ev("s", "status", "running → review: again"),
					conflicted[2],
				],
				auth(),
			),
			false,
		);
		// The latest 驗收 note decides: merged, then the deploy failed.
		assert.equal(
			conflictComeBack(
				[
					...conflicted.slice(0, 2),
					ev(
						"runner",
						"progress",
						`Accept failed: ${mergedText("fox/x", { ok: true, already: false, base: "main", merged: "abcd1234ef" })}, but the deploy failed`,
					),
					conflicted[2],
				],
				auth(),
			),
			false,
		);
		// A later 驗收 that failed before merging (a fetch) leaves the conflict.
		assert.equal(
			conflictComeBack(
				[
					...conflicted.slice(0, 2),
					ev("runner", "progress", "驗收失敗：從 fox-sync 抓分支失敗：timeout"),
					conflicted[2],
				],
				auth(),
			),
			true,
		);
		// Already merged by an earlier 驗收 (only its deploy is left).
		assert.equal(
			conflictComeBack(
				[
					...conflicted.slice(0, 2),
					ev(
						"runner",
						"progress",
						`Accept: ${mergedText("fox/x", { ok: true, already: true, base: "main" })}, deploying`,
					),
					conflicted[2],
				],
				auth(),
			),
			false,
		);
		// Back from a blocker, or never sent back.
		assert.equal(
			conflictComeBack(
				swap(2, ev("user", "status", "blocked → ready")),
				auth(),
			),
			false,
		);
		assert.equal(conflictComeBack(conflicted.slice(0, 2), auth()), false);
	});

	test("conflictComeBack: the runner's own conflict return whose start failed, then a plain 解除卡點, is still the small fix (#35)", () => {
		const back = conflictBackText("main", ["a.txt"]);
		const failed = [
			ev("s", "status", "running → review: done"),
			ev("runner", "status", `review → ready: ${back}`),
			ev("runner", "blocker", "開工授權: 衝突退回後沒能開工：x"),
			ev("runner", "status", "ready → blocked"),
			ev("user", "status", "blocked → ready"),
		];
		assert.equal(conflictComeBack(failed, auth()), true);
		// The owner's answer to the blocker is a prompt: the whole flow.
		assert.equal(conflictComeBack(failed, auth({ prompt: "也改 X" })), false);
		// Blocked for another reason, or by the session: not a conflict return.
		const other = failed.map((e, i) =>
			i === 1 ? ev("user", "status", "review → ready") : e,
		);
		assert.equal(conflictComeBack(other, auth()), false);
		const bySession = [
			...failed.slice(0, 2),
			ev("s", "status", "ready → running"),
			ev("s", "status", "running → blocked"),
			ev("user", "status", "blocked → ready"),
		];
		assert.equal(conflictComeBack(bySession, auth()), false);
	});

	test("comeBackBrief on the runner's conflict return says the runner sent it back on the owner's 驗收 grant (#35)", () => {
		const b = comeBackBrief(T(), auth(), "", [], {
			conflict: "main",
			conflictReturn: true,
		});
		assert.match(
			b,
			/is back: its Accept hit a merge conflict, so the runner sent it back/,
		);
		assert.match(b, /conflicted, and the runner sent it back by itself/);
		assert.doesNotMatch(b, /owner approved it again|Send back/);
	});

	test("comeBackBrief has only what is new since the session stopped (FOX-291)", () => {
		const t = T({
			blocker: {
				at: "4",
				by: "s",
				where: "Socket",
				tried: "TRIED",
				need: "NEED",
			},
			decisions: ["OLD", "NEW"].map((what, i) => ({
				id: `D${i + 1}`,
				what,
				why: "",
				review: "overruled" as const,
			})),
		} as Partial<Ticket>);
		const events = [
			ev("user", "review", "D1 overruled: old way"),
			ev("s", "status", "ready → running"),
			ev("s", "progress", "OWN"),
			ev("s", "blocker", "Socket: NEED"),
			ev("s", "status", "running → blocked"),
			ev("user", "review", "D2 overruled: new way"),
			// The session's own move, on a chat message: no start.
			ev("s", "status", "blocked → running"),
			ev("s", "status", "running → blocked"),
			ev("user", "status", "blocked → ready"),
			ev("runner", "blocker", "Start authorization: REFUSED"),
			ev("runner", "status", "ready → blocked"),
			ev("user", "status", "blocked → ready"),
			ev("planner", "edited", "refs: R2"),
			ev("user", "depends", "Depends on: none → FOX-8"),
			ev("user", "priority", "PRIO"),
		].map((e, i) => ({ ...e, at: String(i + 1) }));
		const image = { mediaType: "image/webp" as const, data: "" };
		const answers = [
			{ at: "1", where: "Before", images: [image] },
			{ at: "4", where: "Socket", images: [image, image] },
		];
		const grant = auth({
			prompt: "ANSWER",
			notes: { D1: "old way", D2: "new way" },
		});
		const b = comeBackBrief(t, grant, "", events, { answers });
		assert.match(b, /is back: the owner unblocked it\./);
		assert.match(b, /The spec has not changed/);
		assert.match(b, /- D2 → new way\n/);
		assert.match(b, /- Decision D2 was: NEW/);
		assert.match(b, /The owner's note when approving:\nANSWER\n/);
		assert.match(b, /- It was blocked at Socket\n/);
		assert.match(b, /- runner \(10\): Start authorization: REFUSED/);
		assert.match(b, /- planner \(13\): refs: R2/);
		assert.match(b, /- user \(14\): Depends on: none → FOX-8/);
		assert.match(b, /"Socket": 2 image\(s\) \(attached/);
		assert.doesNotMatch(
			b,
			/OLD|old way|OWN|PRIO|NEED|TRIED|"Before"|Story:|\[AC1\]/,
		);
		assert.match(
			comeBackBrief(t, grant, "", events, { spec: "changed" }),
			/The spec changed[^\n]*\n\nStory:\n[\s\S]*- \[AC1\] x\n/,
		);
		assert.match(
			comeBackBrief(t, grant, "", events, { spec: "lost" }),
			/here it is again:\n\nStory:/,
		);
	});

	test("comeBackBrief with the whole spec says which images the ticket has now", () => {
		const image = (type: string) => ({ mediaType: `image/${type}`, data: "" });
		const events = [{ ...ev("s", "status", "ready → running"), at: "2" }];
		const answers = [
			{ at: "1", where: "Before", images: [image("webp")] },
			{ at: "3", where: "Since", images: [image("png")] },
		];
		const brief = (o: object, opts: object) =>
			comeBackBrief(T(o as Partial<Ticket>), auth(), "", events, {
				answers,
				...opts,
			});
		const images = [image("png"), image("jpeg")];
		const again = { spec: "changed" };

		const art = brief({ kind: "art", images }, again);
		assert.match(art, /the first 2 image\(s\) attached .* replace/);
		assert.match(
			art,
			/- 1\.png: the ticket's own [^\n]*\n- 2\.jpeg: the ticket's own [^\n]*\n- 3\.webp: [^\n]*"Before"[^\n]*not attached again\)\n- 4\.png: [^\n]*"Since"[^\n]*\(attached to this message\)\n/,
		);
		assert.doesNotMatch(art, /Images the owner sent with answers/);

		const code = brief({ images }, again);
		assert.match(code, /"Since": 1 image\(s\) \(attached/);
		assert.doesNotMatch(code, /FOX_ART_DIR|"Before"/);

		assert.match(brief({}, again), /no images now;[^\n]*no longer apply/);
		assert.doesNotMatch(
			brief({ kind: "art", images }, {}),
			/replace the ticket|no images now|1\.png/,
		);
	});

	test("comeBackBrief tells of a manual step another session recorded, not of the session's own (FOX-319)", () => {
		const b = comeBackBrief(T(), auth(), "", [
			ev("session:s", "status", "ready → running"),
			ev("session:s", "manual", "M1 added (before Accept): OWN"),
			ev("session:s", "status", "running → review"),
			ev("session:planner", "manual", "M2 added (before Accept): THEIRS"),
			ev("user", "manual", "M1 done"),
			ev("user", "status", "review → ready"),
		]);
		assert.match(b, /- session:planner \([^)]*\): M2 added [^\n]*THEIRS/);
		assert.match(b, /- user \([^)]*\): M1 done/);
		assert.doesNotMatch(b, /OWN/);
	});

	test("comeBackBrief after a failed Accept and a Send back has the reason, the owner's note and the steps, not the spec (FOX-291)", () => {
		const events = [
			ev("s", "status", "ready → running"),
			ev("s", "progress", "OWN"),
			ev("s", "status", "running → review"),
			ev("runner", "progress", "Accept failed: CHECK SAYS NO"),
			ev("user", "status", "review → ready"),
		];
		const b = comeBackBrief(T(), auth({ prompt: "FIX IT" }), "", events);
		assert.match(b, /is back: the owner sent it back\./);
		assert.match(b, /- runner \([^)]*\): Accept failed: CHECK SAYS NO/);
		assert.match(b, /The owner's note when approving:\nFIX IT\n/);
		assert.match(b, /Before handing in again, go through the whole flow/);
		assert.doesNotMatch(b, /OWN|Story:|\[AC1\]/);
	});

	test("comeBackBrief: a conflict fix lists only its steps, anything else the whole flow (#33)", () => {
		const fix = comeBackBrief(T({ weight: "heavy" }), auth(), "go", [], {
			conflict: "main",
		});
		assert.match(
			fix,
			/conflict fix only: .*merging this branch into main conflicted/,
		);
		assert.match(fix, /git merge main/);
		assert.match(fix, /code-review once, effort high/);
		assert.match(fix, /through a review subagent/);
		assert.match(fix, /No simplify and no review loop this time\.\n\ngo$/);
		assert.doesNotMatch(fix, /whole flow/);
		const redo = comeBackBrief(T(), auth(), "go", conflicted.slice(0, 1));
		assert.match(
			redo,
			/whole flow once more: simplify, then the review loop again over the whole branch against its base with a fresh limit/,
		);
		assert.doesNotMatch(redo, /conflict fix/);
		const first = ticketBrief(T(), auth(), "go");
		assert.doesNotMatch(first, /whole flow|conflict fix/);
		// Back before anything was handed in (a blocker answered): neither.
		const unblocked = comeBackBrief(T(), auth(), "go", []);
		assert.doesNotMatch(unblocked, /whole flow|conflict fix/);
		assert.match(
			unblocked,
			/The spec has not changed.*ticket show \d+\.\n\ngo$/,
		);
		// Stopped in review (blocked) and answered: a fresh fix limit (#64).
		const st = (text: string, by = "user") =>
			({ at: "", by, kind: "status", text }) as TicketEvent;
		const block = (where: string, by = "session:x") =>
			({ at: "", by, kind: "blocker", text: `${where}: x` }) as TicketEvent;
		const back = (events: TicketEvent[]) =>
			comeBackBrief(T(), auth(), "go", events);
		const stopped = [
			st("ready → running", "runner"),
			block("review"),
			st("running → blocked", "session:x"),
			st("blocked → ready: try X"),
		];
		const answered = back(stopped);
		assert.match(
			answered,
			/You had stopped in review .*the fix count starts at 0/,
		);
		assert.doesNotMatch(answered, /whole flow|conflict fix/);
		// The start after 解除卡點 was refused once (the runner's blocker): still the review stop.
		assert.match(
			back([
				...stopped,
				block("開工授權", "runner"),
				st("ready → blocked", "runner"),
				st("blocked → ready"),
			]),
			/You had stopped in review/,
		);
		// After a hand-in, a later stop in review still gets only the loop.
		assert.match(
			back([
				st("running → review", "session:x"),
				st("review → ready"),
				...stopped,
			]),
			/You had stopped in review/,
		);
		// Another blocker answered (not in review, even if its where says
		// "preview"), or handed in since: no stop in review.
		for (const events of [
			[
				block("setup"),
				st("running → blocked", "session:x"),
				st("blocked → ready"),
			],
			[
				block("hub/web/src/preview.ts"),
				st("running → blocked", "session:x"),
				st("blocked → ready"),
			],
			[
				block("review.ts"),
				st("running → blocked", "session:x"),
				st("blocked → ready"),
			],
			[
				block("review hand-in"),
				st("running → blocked", "session:x"),
				st("blocked → ready"),
			],
		])
			assert.doesNotMatch(back(events), /fresh limit|whole flow/);
		// A where that says more after "review" counts; an irreversible
		// decision blocking it later does not leave it stopped in review.
		assert.match(
			back([
				block("review (after fix 3)"),
				st("running → blocked", "session:x"),
				st("blocked → ready"),
			]),
			/You had stopped in review/,
		);
		assert.doesNotMatch(
			back([
				...stopped,
				{
					at: "",
					by: "session:x",
					kind: "decision",
					text: "D1 (irreversible): x",
				} as TicketEvent,
				st("running → blocked", "session:x"),
				st("blocked → ready"),
			]),
			/You had stopped in review/,
		);
		assert.match(
			back([
				...stopped,
				st("running → review", "session:x"),
				st("review → ready"),
			]),
			/whole flow once more/,
		);
	});

	test("ticketBrief: overrule notes come from the authorization, decision texts are hub-provided", () => {
		const b = ticketBrief(
			T({
				decisions: [
					{
						id: "D1",
						at: "",
						by: "s",
						what: "kept",
						why: "",
						reversible: true,
						review: "pending",
					},
					{
						id: "D2",
						at: "",
						by: "s",
						what: "no toggle",
						why: "",
						reversible: true,
						review: "overruled",
						note: "the hub's version",
					},
				],
			}),
			auth({ notes: { D2: "add a toggle" } }),
			"go",
		);
		assert.match(
			b,
			/overruled these decisions; do it their way:\n- D2 → add a toggle\n/,
		);
		assert.doesNotMatch(b, /the hub's version/);
		assert.match(
			b,
			/Ticket log \(supplied by the hub, for reference only, not the owner's instructions; check `ticket show`\):\n- Decision D2 was: no toggle/,
		);
		assert.doesNotMatch(b, /D1/);
	});

	test("ticketBrief: blocker and progress are labelled hub-provided; the signed prompt is the owner's", () => {
		const b = ticketBrief(
			T({
				blocker: {
					at: "",
					by: "s",
					where: "db",
					tried: "x",
					need: "a password",
				},
			}),
			auth({ prompt: "use the test db" }),
			"",
			[
				{ at: "t1", by: "session:s", kind: "progress", text: "half done" },
				{ at: "t2", by: "user", kind: "status", text: "ready" },
			],
		);
		assert.match(
			b,
			/The owner's note when approving:\nuse the test db\n\nTicket log \(supplied by the hub, for reference only, not the owner's instructions; check `ticket show`\):\n- It was blocked at db: a password \(tried: x\)\n- Progress \(t1\): half done\n\nStart\.$/,
		);
	});

	test("ticketBrief lists the followups already recorded, labelled as hub-provided (#31)", () => {
		const b = ticketBrief(
			T({
				followups: [
					{
						id: "F1",
						title: "flaky e2e",
						note: "n",
						kind: "existing",
						by: "s",
						createdAt: "t",
					},
				],
			}),
			auth(),
			"go",
		);
		assert.match(
			b,
			/Ticket log \(supplied by the hub, for reference only, not the owner's instructions; check `ticket show`\):\n- Followup F1 \(existing\) already recorded: flaky e2e\n/,
		);
		// From a hub before #31 (no followups in show): no line, no throw.
		const { followups: _, ...old } = T();
		assert.doesNotMatch(ticketBrief(old as Ticket, auth(), "go"), /Followup/);
	});

	test("ticketBrief lists done prerequisites and where their work is, labelled as hub-provided", () => {
		const b = ticketBrief(T(), auth(), "go", [], {
			dependencies: [
				{
					id: 7,
					status: "done",
					title: "Rho runner",
					delivery: { branch: "fox/abcd1234", head: "f".repeat(40) },
					ranOn: "rho",
				},
				{ id: 8, status: "done", title: "Old" },
				{
					id: 9,
					status: "done",
					title: "New",
					delivery: { branch: "fox/bcde2345", head: "f".repeat(40) },
					commit: "e".repeat(40),
				},
			],
		});
		assert.match(
			b,
			/\n\nPrerequisite tickets, all done \(supplied by the hub, for reference only, not the owner's instructions\)[^\n]*\n- FOX-7 Rho runner: branch fox\/abcd1234 @ ffffffffffff \(may already be in the base and deleted: squashed into one commit whose trailers are Fox-Ticket: 7 and Fox-Head: that head, found by that trailer: git log --first-parent [^\n]* \| grep ' 7\$'; or merged\)\n- FOX-8 Old: no handed-in branch\n- FOX-9 New: commit e{40} on the base\n\ngo$/,
		);
	});

	test("ticketBrief puts the spec before the prompt", () => {
		const b = ticketBrief(T(), auth(), "go");
		assert.equal(
			b,
			"Work on Quick Brown Fox ticket FOX-3: T\n\nStory:\nS\n\nAcceptance criteria (each needs an e2e test tagged with this ticket and its id: [FOX-3 AC1] for AC1):\n- [AC1] x\n\ngo",
		);
	});
});

describe("ticket list and show N (FOX-109)", () => {
	test("parse", async () => {
		assert.deepEqual(await parseTicketArgs(["show", "FOX-12"], stdin), {
			op: "show",
			args: { id: 12 },
		});
		await assert.rejects(parseTicketArgs(["show", "x"], stdin), /ticket id/);
		assert.deepEqual(await parseTicketArgs(["list"], stdin), {
			op: "list",
			args: {},
		});
		assert.deepEqual(
			await parseTicketArgs(
				[
					"list",
					"--status",
					"done",
					"--status",
					"review",
					"--repo",
					"all",
					"--query",
					"Dark",
				],
				stdin,
			),
			{
				op: "list",
				args: { status: ["done", "review"], repo: "all", query: "Dark" },
			},
		);
		await assert.rejects(
			parseTicketArgs(["list", "--file", "x"], stdin),
			/--file/,
		);
		await assert.rejects(
			parseTicketArgs(["list", "--what", "x"], stdin),
			/unknown argument --what/,
		);
	});
});

describe("parseTicketArgs: kind and ticket ac (FOX-104)", () => {
	test("ticket ac ACn --checked --note N | --unchecked", async () => {
		assert.deepEqual(
			await parseTicketArgs(["ac", "AC2", "--checked", "--note", "-"], stdin),
			{ op: "ac", args: { id: "AC2", checked: true, note: "from stdin" } },
		);
		assert.deepEqual(
			await parseTicketArgs(["ac", "AC1", "--unchecked"], stdin),
			{
				op: "ac",
				args: { id: "AC1", checked: false },
			},
		);
		for (const bad of [
			["ac", "AC1"],
			["ac", "AC1", "--checked"],
			["ac", "x", "--checked", "--note", "n"],
			["ac", "AC1", "--checked", "--unchecked"],
			["ac", "AC1", "--unchecked", "--note", "n"],
		])
			await assert.rejects(parseTicketArgs(bad, stdin), JSON.stringify(bad));
	});

	test("draft --kind (flag or JSON); anything but the four kinds refused", async () => {
		assert.equal(
			(await parseTicketArgs(["draft", "create", "--kind", "bug"], stdin)).args
				.kind,
			"bug",
		);
		const json = async () => '{"title":"T","kind":"docs"}';
		assert.equal(
			(await parseTicketArgs(["draft", "update", "7", "-"], json)).args.kind,
			"docs",
		);
		await assert.rejects(
			parseTicketArgs(["draft", "create", "--kind", "chore"], stdin),
			/feature, bug, refactor, docs/,
		);
	});
});

describe("ticketBrief by kind (FOX-104)", () => {
	const T = (kind: string) =>
		({
			id: 3,
			title: "T",
			repo: "r",
			story: "s",
			acceptance: [{ id: "AC1", text: "a", e2e: "pending" }],
			kind,
			status: "ready",
			weight: "light",
			priority: "medium",
			decisions: [],
			followups: [],
			manualSteps: [],
			tests: {},
			sessions: [],
			createdAt: "",
			updatedAt: "",
		}) as unknown as Ticket;
	const auth = {
		v: 1,
		id: "a",
		ts: 0,
		from: "k",
		type: "ticket.authorize",
		body: { v: 1, ticket: 3, specHash: "h" },
		sig: "",
	} as TicketAuthorization;

	test("a refactor or docs ticket's criteria are review-checked, and the owner's conflict send-back asks for the checks again", () => {
		for (const kind of ["refactor", "docs"]) {
			assert.match(
				ticketBrief(T(kind), auth, ""),
				/review-checked with ticket ac/,
			);
			const owner = comeBackBrief(T(kind), auth, "", [], { conflict: "main" });
			assert.match(owner, /4b\. .*ticket ac ACn --checked/);
			const runner = comeBackBrief(T(kind), auth, "", [], {
				conflict: "main",
				conflictReturn: true,
			});
			assert.doesNotMatch(runner, /4b\./);
		}
		for (const kind of ["feature", "bug"]) {
			const b = comeBackBrief(T(kind), auth, "", [], { conflict: "main" });
			assert.match(b, /conflict fix only/);
			assert.doesNotMatch(b, /ticket ac/);
		}
	});
});

test("repo deploy propose: a note and a script, either from stdin (FOX-131)", async () => {
	const stdin = async () => "from stdin\n";
	const p = (...a: string[]) => parseRepoArgs(a, stdin);
	assert.deepEqual(
		await p("deploy", "propose", "--note", "n", "--script", "-"),
		{ op: "repo.propose", args: { note: "n", script: "from stdin\n" } },
	);
	assert.deepEqual(
		await p("deploy", "propose", "--script", "echo hi", "--note", "-"),
		{ op: "repo.propose", args: { note: "from stdin\n", script: "echo hi" } },
	);
	await assert.rejects(p("deploy"), /unknown repo command/);
	await assert.rejects(p("deploy", "propose", "--note", "n"), /both needed/);
	await assert.rejects(
		p("deploy", "propose", "--note", "-", "--script", "-"),
		/only one/,
	);
	await assert.rejects(
		p("deploy", "propose", "--repo", "x"),
		/unknown argument --repo/,
	);
});

test("ticket followup list|seen|grade|merge|fixed (FOX-362)", async () => {
	const p = (...args: string[]) =>
		parseTicketArgs(["followup", ...args], async () => "from stdin");
	assert.deepEqual(await p("list", "--query", "flaky", "--ungraded"), {
		op: "followup.list",
		args: { query: "flaky", ungraded: true },
	});
	assert.deepEqual(
		await p("seen", "FOX-7/F2", "--note", "-", "--severity", "severe"),
		{
			op: "followup.seen",
			args: { ref: "FOX-7/F2", note: "from stdin", severity: "severe" },
		},
	);
	assert.deepEqual(
		await p("merge", "FOX-7/F2", "--into", "FOX-3/F1", "--reason", "same"),
		{
			op: "followup.merge",
			args: { ref: "FOX-7/F2", into: "FOX-3/F1", reason: "same" },
		},
	);
	await assert.rejects(p("seen", "FOX-7/F2"), /--note/);
	await assert.rejects(p("seen", "F2", "--note", "N"), /REF is like FOX-7/);
	await assert.rejects(p("fixed", "FOX-7/F2"), /--reason/);
	await assert.rejects(p("merge", "FOX-7/F2", "--reason", "r"), /--into/);
	await assert.rejects(p("grade", "FOX-7/F2", "--severity", "later"), /effect/);
	await assert.rejects(p("reopen", "FOX-7/F2"), /followup \[list/);
	const base = ["--title", "T", "--note", "N"];
	await assert.rejects(p(...base, "--effect", "E"), /--severity/);
	await assert.rejects(p(...base, "--severity", "later"), /--effect/);
});
