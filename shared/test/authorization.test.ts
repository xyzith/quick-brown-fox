import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	checkAuthorization,
	checkConflictAuthorization,
	generateSigningKey,
	imagesHash,
	importPublicKey,
	isAuthorization,
	isConflictAuthorization,
	parseCommandBody,
	signAuthorization,
	signConflictAuthorization,
	specHash,
	type Ticket,
} from "../src/index.ts";

const ticket = (over: Partial<Ticket> = {}): Ticket => ({
	id: 7,
	title: "Dark mode",
	repo: "/srv/app",
	story: "As the owner I want dark mode.",
	acceptance: [
		{ id: "AC1", text: "page is dark", e2e: "pending" },
		{ id: "AC2", text: "toggle persists", e2e: "passing" },
	],
	status: "ready",
	weight: "light",
	priority: "medium",
	decisions: [],
	followups: [],
	manualSteps: [],
	tests: {},
	sessions: [],
	createdAt: "2026-11-26T00:00:00Z",
	updatedAt: "2026-11-26T00:00:00Z",
	...over,
});

describe("start authorizations", () => {
	test("specHash covers title, repo, story, criteria (ids, texts, order) and weight only", async () => {
		const h = await specHash(ticket());
		assert.match(h, /^[A-Za-z0-9_-]{43}$/);
		// Not covered: status, test results, sessions, priority.
		assert.equal(
			await specHash(
				ticket({
					status: "running",
					sessions: ["x"],
					priority: "high",
					acceptance: [
						{ id: "AC1", text: "page is dark", e2e: "failing" },
						{ id: "AC2", text: "toggle persists", e2e: "pending" },
					],
				}),
			),
			h,
		);
		for (const over of [
			{ title: "Dark mode!" },
			{ repo: "/srv/other" },
			{ story: "As the owner I want light mode." },
			{ weight: "heavy" as const },
			{
				acceptance: [
					{ id: "AC1", text: "toggle persists", e2e: "pending" as const },
					{ id: "AC2", text: "page is dark", e2e: "pending" as const },
				],
			},
			{
				acceptance: [
					{ id: "AC1", text: "page is dark", e2e: "pending" as const },
					{ id: "AC3", text: "toggle persists", e2e: "pending" as const },
				],
			},
		])
			assert.notEqual(await specHash(ticket(over)), h, JSON.stringify(over));
	});

	test("specHash covers the images (FOX-97); no images hashes as before", async () => {
		const h = await specHash(ticket());
		assert.equal(await specHash(ticket({ images: [] })), h);
		const a = { mediaType: "image/png", data: "iVBORw0KGgo=" };
		const b = { mediaType: "image/png", data: "iVBORw0KGgA=" };
		const withA = await specHash(ticket({ images: [a] }));
		assert.notEqual(withA, h);
		assert.notEqual(await specHash(ticket({ images: [b] })), withA);
		assert.notEqual(await specHash(ticket({ images: [a, a] })), withA);
	});

	test("specHash covers the hashes of answer images (FOX-218); none hashes as before", async () => {
		const h = await specHash(ticket());
		assert.equal(await specHash(ticket({ answerImages: [] })), h);
		const img = { mediaType: "image/png", data: "iVBORw0KGgo=" };
		const of = async (data: string) =>
			specHash(
				ticket({
					answerImages: [
						{
							at: "2026-01-01T00:00:00.000Z",
							where: "Round 1",
							hash: await imagesHash([{ ...img, data }]),
						},
					],
				}),
			);
		const withOne = await of(img.data);
		assert.notEqual(withOne, h);
		assert.notEqual(await of("iVBORw0KGgA="), withOne);
	});

	test("a signed authorization verifies against the device key, for that ticket, spec and notes", async () => {
		const key = await generateSigningKey();
		const pub = await importPublicKey(key.pub);
		const lookup = (kid: string) => (kid === key.kid ? pub : undefined);
		const t = ticket({
			decisions: [
				{
					id: "D1",
					at: "",
					by: "s",
					what: "w",
					why: "y",
					reversible: true,
					review: "overruled",
					note: "do it with a toggle",
				},
			],
		});
		const a = await signAuthorization(key, t);
		assert.ok(isAuthorization(a));
		assert.deepEqual(a.body.notes, { D1: "do it with a toggle" });
		assert.match(a.id, /^[0-9a-f-]{36}$/);
		assert.deepEqual(await checkAuthorization(a, t, lookup), {
			ok: true,
			kid: key.kid,
		});
		// Stored grants are not live commands: an old one still verifies.
		const old = { ...a };
		assert.equal((await checkAuthorization(old, t, lookup)).ok, true);

		const no = async (
			auth: unknown,
			tt: Ticket,
			reason: string,
			signed: boolean,
		) =>
			assert.deepEqual(await checkAuthorization(auth, tt, lookup), {
				ok: false,
				reason,
				signed,
			});
		await no(undefined, t, "missing", false);
		await no({ ...a, type: "session.send" }, t, "malformed", false);
		await no(a, ticket({ id: 8, decisions: t.decisions }), "ticket", true);
		await no(a, { ...t, story: "changed" }, "spec", true);
		await no(
			a,
			{ ...t, decisions: [{ ...t.decisions[0], note: "changed" }] },
			"notes",
			true,
		);
		await no(a, { ...t, decisions: [] }, "notes", true);
		// The hub editing the signed body breaks the signature.
		await no(
			{ ...a, body: { ...a.body, notes: { D1: "hub's idea" } } },
			{ ...t, decisions: [{ ...t.decisions[0], note: "hub's idea" }] },
			"bad-signature",
			false,
		);
		const other = await generateSigningKey();
		await no(await signAuthorization(other, t), t, "unknown-key", false);
	});

	test("notes and prompt can be given explicitly", async () => {
		const key = await generateSigningKey();
		const a = await signAuthorization(key, ticket(), {
			notes: { D2: "x" },
			prompt: "  the answer  ",
		});
		assert.deepEqual(a.body.notes, { D2: "x" });
		assert.equal(a.body.prompt, "the answer");
		const b = await signAuthorization(key, ticket());
		assert.equal(b.body.notes, undefined);
		assert.notEqual(a.id, b.id);
	});

	test("a conflict grant (#35): bound to the ticket, spec, notes and the handed-in head; never taken as a plain start authorization, nor the other way round", async () => {
		const key = await generateSigningKey();
		const pub = await importPublicKey(key.pub);
		const lookup = (kid: string) => (kid === key.kid ? pub : undefined);
		const head = "c".repeat(40);
		const t = ticket({
			status: "review",
			delivery: { branch: "fox/x", head, at: "" },
		});
		const g = await signConflictAuthorization(key, t);
		assert.ok(isConflictAuthorization(g));
		assert.equal(isAuthorization(g), false);
		assert.equal(g.body.head, head);
		assert.equal("prompt" in g.body, false);
		assert.deepEqual(await checkConflictAuthorization(g, t, lookup), {
			ok: true,
			kid: key.kid,
		});
		const no = async (tt: Ticket, reason: string) =>
			assert.deepEqual(await checkConflictAuthorization(g, tt, lookup), {
				ok: false,
				reason,
				signed: true,
			});
		await no({ ...t, id: 8 }, "ticket");
		await no({ ...t, story: "changed" }, "spec");
		await no(
			{ ...t, delivery: { branch: "fox/x", head: "d".repeat(40), at: "" } },
			"head",
		);
		// Each kind only through its own check.
		assert.equal((await checkAuthorization(g, t, lookup)).ok, false);
		const plain = await signAuthorization(key, t);
		assert.equal(
			(await checkConflictAuthorization(plain, t, lookup)).ok,
			false,
		);
		// A prompt never rides on it (the hub cannot add one: signed body).
		assert.equal(
			isConflictAuthorization({ ...g, body: { ...g.body, prompt: "x" } }),
			false,
		);
		await assert.rejects(
			signConflictAuthorization(key, ticket()),
			/no handed-in branch/,
		);
		// ticket.accept carries it only for its own ticket.
		assert.deepEqual(
			parseCommandBody("ticket.accept", { ticket: 7, conflictAuth: g }),
			{
				ok: true,
				body: { ticket: 7, conflictAuth: g },
			},
		);
		assert.deepEqual(parseCommandBody("ticket.accept", { ticket: 7 }), {
			ok: true,
			body: { ticket: 7 },
		});
		for (const [body, why] of [
			[{ ticket: 8, conflictAuth: g }, /another ticket/],
			[{ ticket: 7, conflictAuth: plain }, /not a conflict grant/],
		] as const) {
			const r = parseCommandBody("ticket.accept", body);
			assert.ok(!r.ok && why.test(r.error), JSON.stringify(r));
		}
	});
});
