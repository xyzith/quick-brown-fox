import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import {
	generateSigningKey,
	signAuthorization,
	type Ticket,
	usdText,
} from "@fox/shared";
import { TEST_REPOS } from "../../shared/test/fixtures/repos.ts";
import { hashSpec, TicketError, TicketStore } from "../src/tickets.ts";

const S = "0b5c2f6e-3a43-4c39-9a51-6f1e8f1d2c3b";
const spec = {
	title: "Dark mode",
	repo: "fox",
	story: "As the owner I want a dark theme.",
	acceptance: ["The page is dark"],
	weight: "light",
};

describe("bookings in the store (FOX-196)", () => {
	let s: TicketStore;
	beforeEach(() => {
		s = new TicketStore(":memory:", undefined, TEST_REPOS);
	});
	const last = (id: number) => s.events(id).at(-1);

	test("a planner's booking comes with its reason and is told from history's", () => {
		const t = s.draftCreate(S, spec);
		assert.equal(t.booking, undefined);
		assert.equal(t.bookingBaseline, undefined);
		s.draftUpdate(t.id, S, { booking: 4.2, bookingReason: "many pages" });
		assert.deepEqual(s.get(t.id)?.booking, {
			usd: 4.2,
			by: "planner",
			reason: "many pages",
		});
		assert.match(last(t.id)?.text ?? "", /none → \$4\.20: many pages/);
		for (const bad of [
			{ booking: 4 },
			{ bookingReason: "r" },
			{ booking: 0, bookingReason: "r" },
			{ booking: "4", bookingReason: "r" },
		])
			assert.throws(() => s.draftUpdate(t.id, S, { ...bad }), TicketError);
		assert.equal(s.get(t.id)?.booking?.usd, 4.2);
	});

	test("the owner's booking leaves the spec's hash alone and null goes back to history", async () => {
		const t = s.create(spec, "user");
		const before = await hashSpec(s.get(t.id) as Ticket);
		assert.deepEqual(s.setBooking(t.id, 9, "user").booking, {
			usd: 9,
			by: "owner",
		});
		assert.equal(await hashSpec(s.get(t.id) as Ticket), before);
		const events = s.events(t.id).length;
		s.setBooking(t.id, 9, "user");
		assert.equal(s.events(t.id).length, events);
		assert.equal(s.setBooking(t.id, null, "user").booking, undefined);
		assert.match(last(t.id)?.text ?? "", /\(from history\)/);
		for (const bad of [0, "9", undefined, 1e9])
			assert.throws(() => s.setBooking(t.id, bad, "user"), TicketError);
		assert.equal(usdText(2.371), "$2.37");
	});

	test("history's booking rests on the last 10 done, whatever their ids and later edits (FOX-209)", async () => {
		const key = await generateSigningKey();
		const finish = async (id: number, usd: number) => {
			const grant = await signAuthorization(key, s.get(id) as Ticket);
			s.setStatusByUser(id, "ready", undefined, grant);
			s.start(id, `s-${id}`, "nova");
			s.setCost(id, usd, "nova");
			s.sessionOp(id, `s-${id}`, "status", { status: "review" });
			s.setStatusByUser(id, "done");
		};
		const ten = () =>
			Array.from({ length: 10 }, () => s.create(spec, "user").id);
		const last = ten();
		const early = ten();
		for (const id of early) await finish(id, 10);
		for (const id of last) await finish(id, 20);
		for (const id of early) s.setPriority(id, "high", "user");
		assert.deepEqual(s.create(spec, "user").bookingBaseline, {
			usd: 20,
			tickets: 10,
			basis: "class",
		});
	});
});
