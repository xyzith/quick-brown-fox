import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { MAX_ARTIFACTS, MOTION_TYPE, specHash, type Ticket } from "@fox/shared";
import { TEST_REPOS } from "../../shared/test/fixtures/repos.ts";
import { TicketStore } from "../src/tickets.ts";
import { loaded } from "./fixtures/pictures.ts";

const S = "0b5c2f6e-3a43-4c39-9a51-6f1e8f1d2c3b";
const store = () => new TicketStore(":memory:", undefined, TEST_REPOS);
const image = (data: string) => ({ mediaType: "image/png", data });

/** A running ticket with an artifact at each of `paths`, titled like it. */
function withArtifacts(s: TicketStore, ...paths: string[]) {
	const t = s.create(
		{
			title: "Game",
			repo: "fox",
			story: "As the owner I want a game.",
			acceptance: ["Given A"],
			weight: "light",
		},
		"user",
	);
	s.sessionOp(t.id, S, "status", { status: "running" });
	for (const path of paths) record(s, t.id, { title: path, path });
	return t.id;
}
const record = (s: TicketStore, id: number, args: object) =>
	s.sessionOp(id, S, "artifact", { command: "make", note: "n", ...args });
const finish = (s: TicketStore, id: number) => {
	s.sessionOp(id, S, "status", { status: "review" });
	s.setStatusByUser(id, "done");
};
const get = (s: TicketStore, id: number) => s.get(id) as Ticket;
const shown = (s: TicketStore, id: number) =>
	s.shownArtifacts(get(s, id)).map((a) => a.path);

describe("artifacts (FOX-323)", () => {
	test("the same title replaces the artifact and its pictures; the spec's hash stays", async () => {
		const s = store();
		const id = withArtifacts(s, "a");
		const hash = await specHash(get(s, id));
		record(s, id, {
			title: "x",
			path: "x.png",
			images: [image("iVBORw0KGgoAAAAA")],
		});
		record(s, id, {
			title: "x",
			path: "y.png",
			images: [image("iVBORw0KGgoBBBBB")],
			command: undefined,
		});
		const [a, x, ...rest] = s.shownArtifacts(get(s, id));
		assert.deepEqual(a.run, { command: "make", note: "n" });
		assert.equal(x.path, "y.png");
		assert.equal(x.run, undefined);
		assert.deepEqual(loaded(s, id, x.images), [image("iVBORw0KGgoBBBBB")]);
		assert.deepEqual(rest, []);
		assert.equal(await specHash(get(s, id)), hash);
		assert.ok(!JSON.stringify(s.list()).includes("BBBB"), "not in the list");
	});

	test("one with nothing to look at or run, a command without a note, and one too many are refused", () => {
		const s = store();
		const id = withArtifacts(s);
		const x = { title: "x", path: "x" };
		assert.throws(
			() => record(s, id, { ...x, command: undefined }),
			/a picture or how to run it/,
		);
		assert.throws(() => record(s, id, { ...x, note: undefined }), /note/);
		assert.deepEqual(shown(s, id), []);
		for (let i = 0; i < MAX_ARTIFACTS; i++)
			record(s, id, { title: `t${i}`, path: "x" });
		assert.throws(() => record(s, id, x), /the limit/);
		record(s, id, { title: "t0", path: "again" });
		assert.equal(shown(s, id)[0], "again");
	});

	test("a motion that cannot be played is refused with the reason, on a blocker too; a good one is kept whole", () => {
		const s = store();
		const id = withArtifacts(s);
		const motion = (keys: object[]) => ({
			motion: {
				mediaType: MOTION_TYPE,
				data: Buffer.from(
					JSON.stringify({
						width: 9,
						height: 9,
						pictures: { "arm.png": {} },
						frames: { a: [{ picture: "arm.png" }] },
						keys,
					}),
				).toString("base64"),
			},
			pictures: { "arm.png": image("iVBORw0KGgoAAAAA") },
		});
		const x = { title: "x", path: "x" };
		const bad = { images: [motion([])] };
		assert.throws(() => record(s, id, { ...x, ...bad }), /Bad motion: .*keys/);
		assert.deepEqual(shown(s, id), []);
		assert.throws(
			() => s.sessionOp(id, S, "blocker", { where: "w", need: "n", ...bad }),
			/Bad motion: .*keys/,
		);
		assert.equal(get(s, id).status, "running");
		const good = motion([{ frame: "a", ms: 100 }]);
		record(s, id, { ...x, images: [good] });
		const [kept] = s.shownArtifacts(get(s, id));
		assert.deepEqual(loaded(s, id, kept.images), [good]);
	});

	test("one can be taken off; a cancelled ticket started over has none left", () => {
		const s = store();
		const id = withArtifacts(s, "a", "b");
		const remove = (title: string) =>
			s.sessionOp(id, S, "artifact", { title, remove: true });
		remove("a");
		assert.deepEqual(shown(s, id), ["b"]);
		assert.throws(() => remove("a"), /has no artifact "a"/);
		s.setStatusByUser(id, "cancelled");
		assert.deepEqual(shown(s, id), ["b"]);
		s.setStatusByUser(id, "draft");
		assert.deepEqual(shown(s, id), []);
	});

	test("a path gone from the base hides its artifact until it is back, on done tickets only", () => {
		const s = store();
		const done = withArtifacts(s, "a", "b");
		finish(s, done);
		const running = withArtifacts(s, "a", "c");
		assert.deepEqual(s.artifactPaths("fox"), ["a", "b"]);
		assert.deepEqual(s.artifactPaths("other-repo"), []);
		const events = s.events(done).length;
		const check = (there: string[], gone: string[]) =>
			s.setArtifactPaths({ repo: "fox", there, gone });
		assert.deepEqual(check(["b"], ["a"]), [done]);
		assert.deepEqual(shown(s, done), ["b"]);
		assert.deepEqual(shown(s, running), ["a", "c"]);
		assert.deepEqual(check(["b"], ["a"]), [], "nothing new");
		assert.deepEqual(s.artifactPaths("fox"), ["a", "b"], "still looked for");
		assert.deepEqual(check(["a", "b"], []), [done]);
		assert.deepEqual(shown(s, done), ["a", "b"]);
		assert.equal(s.events(done).length, events);
	});
});
