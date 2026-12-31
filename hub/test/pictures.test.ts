/** FOX-340: where a ticket's blocker and artifact pictures are kept, and for how long. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { TEST_REPOS } from "../../shared/test/fixtures/repos.ts";
import { HUB_MIGRATIONS } from "../src/migrations.ts";
import { TicketStore } from "../src/tickets.ts";
import { addImage, loaded, shownImages } from "./fixtures/pictures.ts";

const S = "0b5c2f6e-3a43-4c39-9a51-6f1e8f1d2c3b";
const img = (tail: string) => ({
	mediaType: "image/png",
	data: `iVBORw0KGgoAAAAA${tail}`,
});
const [A, B, C] = [img("AAAA"), img("BBBB"), img("CCCC")];
const animation = {
	cells: [
		{ ...A, ms: 80 },
		{ ...B, ms: 90 },
		{ ...A, ms: 200 },
	],
};

function running(s: TicketStore) {
	const t = s.create(
		{
			title: "Fox",
			repo: "fox",
			story: "s",
			acceptance: ["A"],
			weight: "light",
		},
		"user",
	);
	s.sessionOp(t.id, S, "status", { status: "running" });
	return t.id;
}
const block = (s: TicketStore, id: number, images: unknown) =>
	s.sessionOp(id, S, "blocker", { where: "W", need: "N", images });
const artifact = (s: TicketStore, id: number, images: unknown) =>
	s.sessionOp(id, S, "artifact", { title: "x", path: "x", images });
const artifacts = (s: TicketStore, id: number) => {
	const t = s.get(id);
	assert.ok(t);
	return s.shownArtifacts(t).map((a) => loaded(s, id, a.images));
};

/** A store in a file, its raw database beside it. */
function onDisk(f: (path: string) => void) {
	const dir = mkdtempSync(join(tmpdir(), "fox-pictures-"));
	try {
		f(join(dir, "hub.db"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
const count = (db: DatabaseSync) =>
	db.prepare("SELECT count(*) AS n FROM pictures").get()?.n;

describe("pictures of a ticket (FOX-340)", () => {
	test("an image in parts is whole again; a repeated picture is kept once, at one address", () =>
		onDisk((path) => {
			const s = new TicketStore(path, undefined, TEST_REPOS);
			const id = running(s);
			addImage(s, id, "u", animation, 7);
			addImage(s, id, "u", C, 7);
			block(s, id, { upload: "u", count: 2 });
			assert.deepEqual(shownImages(s, id), [animation, C]);
			const [first] = s.get(id)?.blocker?.images ?? [];
			assert.ok(first && "cells" in first);
			assert.equal(first.cells[0].url, first.cells[2].url);
			const db = new DatabaseSync(path);
			assert.equal(count(db), 3);
			db.close();
			s.close();
		}));

	test("parts that are no packed image, or do not end, are refused", () => {
		const s = new TicketStore(":memory:", undefined, TEST_REPOS);
		const id = running(s);
		const send = (part: string, last: boolean) =>
			s.addBlockerImage(id, { upload: "u", part, last });
		assert.throws(() => send("{", true), /no packed image/);
		assert.throws(() => {
			for (let i = 0; i < 10; i++) send("x".repeat(800_000), false);
		}, /too large/);
	});

	for (const end of ["done", "cancelled"] as const)
		test(`${end}: the blocker's pictures go, an artifact's stay, the same picture too`, () => {
			const s = new TicketStore(":memory:", undefined, TEST_REPOS);
			const id = running(s);
			artifact(s, id, [A]);
			block(s, id, [A, B]);
			const urls = s.get(id)?.blocker?.images as { url: string }[];
			const hash = (i: number) => urls[i].url.split("/pictures/")[1];
			if (end === "done") {
				s.sessionOp(id, S, "status", { status: "running" });
				s.sessionOp(id, S, "status", { status: "review" });
			}
			s.setStatusByUser(id, end);
			assert.equal(shownImages(s, id), undefined);
			assert.equal(s.picture(id, hash(1)), undefined);
			assert.ok(s.picture(id, hash(0)), "the artifact has it too");
			assert.deepEqual(artifacts(s, id), [[A]]);
		});

	test("migration 0010-pictures moves the stored ones, drops a finished ticket's candidates, and is safe on a fresh hub.db", () =>
		onDisk((path) => {
			const migration = HUB_MIGRATIONS.find((m) => m.id === "0010-pictures");
			assert.ok(migration);
			const fresh = new DatabaseSync(":memory:");
			migration.run(fresh);
			fresh.close();

			let s = new TicketStore(path, undefined, TEST_REPOS);
			const [open, over] = [running(s), running(s)];
			for (const id of [open, over]) {
				artifact(s, id, [B]);
				block(s, id, [C]);
			}
			s.setStatusByUser(over, "cancelled");
			s.close();
			// As a hub from before kept them: the pictures in the lists.
			const db = new DatabaseSync(path);
			db.exec("DROP TABLE pictures; DELETE FROM blocker_images");
			for (const id of [open, over])
				db.prepare(
					"INSERT INTO blocker_images (ticket, images) VALUES (?, ?)",
				).run(id, JSON.stringify([animation, C]));
			db.prepare("UPDATE artifact_images SET images = ?").run(
				JSON.stringify([B]),
			);
			db.exec("BEGIN IMMEDIATE");
			migration.run(db);
			db.exec("COMMIT");
			assert.equal(count(db), 5);
			db.close();
			s = new TicketStore(path, undefined, TEST_REPOS);
			assert.deepEqual(shownImages(s, open), [animation, C]);
			assert.equal(shownImages(s, over), undefined);
			for (const id of [open, over]) assert.deepEqual(artifacts(s, id), [[B]]);
			s.close();
		}));
});
