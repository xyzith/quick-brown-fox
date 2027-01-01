/** FOX-176: the hub's side of art tickets. */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	generateSigningKey,
	imagesHash,
	signAuthorization,
	type Ticket,
} from "@fox/shared";
import { TEST_REPOS } from "../../shared/test/fixtures/repos.ts";
import { TicketStore } from "../src/tickets.ts";
import { addImage, shownImages } from "./fixtures/pictures.ts";

const S = "0b5c2f6e-3a43-4c39-9a51-6f1e8f1d2c3b";
const PNG = `iVBORw0KGgo${"A".repeat(5)}`;
const img = (tail: string) => ({ mediaType: "image/png", data: PNG + tail });
const spec = {
	title: "Fox",
	repo: "fox",
	story: "s",
	acceptance: ["A"],
	weight: "light",
	kind: "art",
};

describe("a blocker's images", () => {
	const blocked = () => {
		const s = new TicketStore(":memory:", undefined, TEST_REPOS);
		const t = s.create(spec, "user");
		s.sessionOp(t.id, S, "status", { status: "running" });
		s.sessionOp(t.id, S, "blocker", {
			where: "Round 1",
			need: "pick",
			images: [img("AAAA"), img("BBBB")],
		});
		return { s, id: t.id };
	};

	test("kept in order with the ticket, left out of the list and the events", () => {
		const { s, id } = blocked();
		assert.deepEqual(shownImages(s, id), [img("AAAA"), img("BBBB")]);
		const listed = s.list().find((t) => t.id === id);
		assert.equal(listed?.blocker?.where, "Round 1");
		assert.equal(listed?.blocker?.images, undefined);
		assert.doesNotMatch(JSON.stringify(s.events(id)), /iVBORw0KGgo/);
	});

	test("the next blocker's replace them; one with none has none", async () => {
		const { s, id } = blocked();
		const again = async (images?: unknown) => {
			const auth = await signAuthorization(
				await generateSigningKey(),
				s.get(id) as Ticket,
			);
			s.setStatusByUser(id, "ready", undefined, auth);
			s.sessionOp(id, S, "status", { status: "running" });
			s.sessionOp(id, S, "blocker", { where: "W", need: "N", images });
			return shownImages(s, id);
		};
		assert.deepEqual(await again([img("CCCC")]), [img("CCCC")]);
		assert.equal(await again(), undefined);
	});

	test("a refused start keeps the answered round's; the session's next blocker replaces them", async () => {
		const { s, id } = blocked();
		const approve = async () =>
			s.setStatusByUser(
				id,
				"ready",
				undefined,
				await signAuthorization(
					await generateSigningKey(),
					s.get(id) as Ticket,
				),
			);
		await approve();
		assert.equal(s.refuse(id, "no").blocker?.by, "runner");
		assert.deepEqual(shownImages(s, id), [img("AAAA"), img("BBBB")]);
		await approve();
		s.refuse(id, "again");
		assert.deepEqual(shownImages(s, id), [img("AAAA"), img("BBBB")]);
		await approve();
		s.sessionOp(id, S, "status", { status: "running" });
		s.sessionOp(id, S, "blocker", { where: "W", need: "N" });
		assert.equal(shownImages(s, id), undefined);
	});

	test("an animation keeps its cells and their times (FOX-293)", () => {
		const s = new TicketStore(":memory:", undefined, TEST_REPOS);
		const t = s.create(spec, "user");
		s.sessionOp(t.id, S, "status", { status: "running" });
		const cells = [
			{ ...img("AAAA"), ms: 80 },
			{ ...img("BBBB"), ms: 200 },
		];
		const block = (images: unknown) =>
			s.sessionOp(t.id, S, "blocker", { where: "W", need: "N", images });
		assert.throws(
			() => block([{ cells: [cells[0], img("BBBB")] }]),
			/whole number of ms/,
		);
		assert.throws(
			() => block([{ cells: [cells[0], { ...cells[1], ms: 0 }] }]),
			/whole number of ms/,
		);
		assert.equal(s.get(t.id)?.status, "running");
		block([{ cells }, img("CCCC")]);
		assert.deepEqual(shownImages(s, t.id), [{ cells }, img("CCCC")]);
	});

	test("pictures sent one by one go on the blocker that names their upload; one short is refused and blocks nothing (FOX-312)", () => {
		const s = new TicketStore(":memory:", undefined, TEST_REPOS);
		const t = s.create(spec, "user");
		s.sessionOp(t.id, S, "status", { status: "running" });
		const send = (upload: string, tail: string) =>
			addImage(s, t.id, upload, img(tail));
		const block = (upload: string, count: number) =>
			s.sessionOp(t.id, S, "blocker", {
				where: "W",
				need: "N",
				images: { upload, count },
			});
		send("u1", "AAAA");
		send("u2", "BBBB");
		assert.throws(() => block("u1", 1), /did not all arrive/);
		assert.throws(() => block("u2", 2), /did not all arrive/);
		assert.equal(s.get(t.id)?.status, "running");
		send("u2", "CCCC");
		block("u2", 2);
		assert.deepEqual(shownImages(s, t.id), [img("BBBB"), img("CCCC")]);
		assert.throws(() => send("u3", "%"), /not base64/);
	});

	test("one that is no image is refused and blocks nothing", () => {
		const s = new TicketStore(":memory:", undefined, TEST_REPOS);
		const t = s.create(spec, "user");
		s.sessionOp(t.id, S, "status", { status: "running" });
		assert.throws(
			() =>
				s.sessionOp(t.id, S, "blocker", {
					where: "W",
					need: "N",
					images: [{ mediaType: "image/svg+xml", data: "AAAA" }],
				}),
			/Unsupported image type/,
		);
		assert.equal(s.get(t.id)?.status, "running");
	});
});

describe("the owner's answer to candidates (FOX-218)", () => {
	const blocked = (kind = "art", args: Record<string, unknown> = {}) => {
		const s = new TicketStore(":memory:", undefined, TEST_REPOS);
		const t = s.create({ ...spec, kind }, "user");
		s.sessionOp(t.id, S, "status", { status: "running" });
		s.sessionOp(t.id, S, "blocker", {
			where: "Round 1",
			need: "pick",
			images: [img("AAAA"), img("BBBB")],
			...args,
		});
		return { s, id: t.id };
	};
	const answer = async (s: TicketStore, id: number, images: unknown[]) => {
		const t = s.get(id) as Ticket;
		const { at = "", where = "" } = t.blocker ?? {};
		const hash = await imagesHash(images as ReturnType<typeof img>[]);
		const auth = await signAuthorization(await generateSigningKey(), {
			...t,
			answerImages: [...(t.answerImages ?? []), { at, where, hash }],
		});
		s.setStatusByUser(id, "ready", undefined, auth, { images });
		return at;
	};

	test("its images stay through later rounds; the ticket carries only their hash", async () => {
		const { s, id } = blocked();
		const at = await answer(s, id, [img("CCCC")]);
		assert.equal(s.get(id)?.status, "ready");
		s.sessionOp(id, S, "status", { status: "running" });
		s.sessionOp(id, S, "blocker", { where: "Round 2", need: "N" });
		assert.deepEqual(s.answerImages(id, at), [img("CCCC")]);
		assert.deepEqual(s.get(id)?.answerImages, [
			{ at, where: "Round 1", hash: await imagesHash([img("CCCC")]) },
		]);
		assert.throws(() => s.answerImages(id, "other"), /no answer images/);
	});

	test("images the grant did not sign change nothing", async () => {
		const { s, id } = blocked();
		const auth = await signAuthorization(
			await generateSigningKey(),
			s.get(id) as Ticket,
		);
		assert.throws(() =>
			s.setStatusByUser(id, "ready", undefined, auth, {
				images: [img("CCCC")],
			}),
		);
		const t = s.get(id);
		assert.equal(t?.status, "blocked");
		assert.equal(t?.answerImages, undefined);
		assert.throws(
			() => s.answerImages(id, t?.blocker?.at ?? ""),
			/no answer images/,
		);
	});

	test("images are taken only where candidates are", async () => {
		for (const b of [blocked("docs"), blocked("art", { images: undefined })])
			await assert.rejects(
				answer(b.s, b.id, [img("CCCC")]),
				/only an answer to candidate pictures/,
			);
	});

	test("comparisons are a number of the images", () => {
		const { s, id } = blocked("art", { comparisons: 1 });
		assert.equal(s.get(id)?.blocker?.comparisons, 1);
		assert.throws(
			() => blocked("art", { comparisons: 3 }),
			/a number of the images/,
		);
	});

	test("resources cover the candidates, each with a name of its own (FOX-292)", () => {
		const of = (...list: [string, number][]) =>
			list.map(([name, images]) => ({ name, images }));
		const { s, id } = blocked("art", {
			resources: of([" Lamp ", 1], ["Clock", 1]),
		});
		assert.deepEqual(
			s.get(id)?.blocker?.resources,
			of(["Lamp", 1], ["Clock", 1]),
		);
		for (const args of [
			{ resources: of(["Lamp", 1]) },
			{ resources: of(["Lamp", 1], ["Lamp", 1]) },
			{ resources: of(["Lamp", 2], ["Clock", 0]) },
			{ resources: of(["", 1], ["Clock", 1]) },
			{ resources: of(["Lamp", 1], ["Clock", 1]), comparisons: 1 },
			{ resources: [null, null] },
			{ resources: "Lamp" },
		])
			assert.throws(() => blocked("art", args), /a name of its own/);
	});
});
