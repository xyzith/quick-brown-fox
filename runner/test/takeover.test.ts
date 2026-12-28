import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	generateSigningKey,
	signAuthorization,
	type Ticket,
} from "@fox/shared";
import { notHere } from "../src/takeover.ts";
import { ticketBrief } from "../src/ticket-run.ts";

const base = {
	id: 7,
	title: "T",
	repo: "fox",
	story: "S",
	acceptance: [{ id: "AC1", text: "a", e2e: "pending" }],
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
} as unknown as Ticket;

describe("notHere (FOX-65)", () => {
	test("another runner's ticket, or a reassign grant to another runner, is not started here", async () => {
		assert.equal(notHere(base, "rho"), undefined);
		assert.match(
			notHere({ ...base, ranOn: "nova" }, "rho") ?? "",
			/is on another runner \(nova\)/,
		);
		const key = await generateSigningKey();
		const toNova = await signAuthorization(key, base, { runner: "nova" });
		assert.match(
			notHere({ ...base, ranOn: "rho", authorization: toNova }, "rho") ?? "",
			/reassigns it to another runner \(nova\)/,
		);
		assert.equal(
			notHere({ ...base, ranOn: "nova", authorization: toNova }, "nova"),
			undefined,
		);
	});
});

describe("the takeover brief (FOX-65)", () => {
	test("says another runner takes over, where the code starts and what did not come along", async () => {
		const key = await generateSigningKey();
		const auth = await signAuthorization(key, base, { runner: "rho" });
		const head = "a".repeat(40);
		const t: Ticket = {
			...base,
			decisions: [
				{
					id: "D1",
					at: "",
					by: "s",
					what: "read it as A",
					why: "",
					reversible: true,
					review: "overruled",
					note: "B instead",
				},
			],
			delivery: { branch: "fox/12345678", head, at: "x" },
		} as Ticket;
		const h = {
			from: "nova" as const,
			to: "rho" as const,
			at: "",
			head,
			branch: "fox/12345678",
			sessions: ["s1"],
		};
		const b = ticketBrief(t, auth, "Start.", [], {
			takeover: { ...h, start: head },
		});
		assert.match(b, /taken over from runner nova/);
		assert.match(
			b,
			/Another runner takes it over; this is not the same session/,
		);
		assert.ok(b.includes(head.slice(0, 12)));
		assert.match(b, /Unpushed changes/);
		assert.match(b, /Decision D1 \(overruled, owner's note: B instead\)/);
		const fromBase = ticketBrief(base, auth, "Start.", [], {
			takeover: { ...h, head: undefined, branch: undefined },
		});
		assert.match(fromBase, /The code starts from the base/);
	});

	test("names the files of the owner's answer images, after the ticket's own (FOX-218)", async () => {
		const auth = await signAuthorization(await generateSigningKey(), base);
		const img = { mediaType: "image/webp", data: "" };
		const art: Ticket = {
			...base,
			kind: "art",
			images: [{ mediaType: "image/png", data: "" }],
		};
		const answers = [
			{ at: "1", where: "Round 1", images: [img, img] },
			{ at: "2", where: "Round 2", images: [img] },
		];
		const lines = ticketBrief(art, auth, "Go.", [], { answers }).split("\n");
		const of = (where: string) =>
			lines.find((l) => l.startsWith(`- with the answer to "${where}"`));
		assert.match(
			of("Round 1") ?? "",
			/reference\/2\.webp, .*reference\/3\.webp \(attached/,
		);
		assert.match(of("Round 2") ?? "", /reference\/4\.webp \(attached/);
	});
});
