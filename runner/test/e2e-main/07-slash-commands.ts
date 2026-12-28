/**
 * Slash commands for the chat box (FOX-14). A module of e2e-main.test.ts (FOX-67).
 */

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, describe, test } from "node:test";
import type { SessionCommands, SessionHistory } from "@fox/shared";
import type { MainCtx } from "../fixtures/e2e-main.ts";
import { gitRepo, waitFor } from "../fixtures/util.ts";

export function register(ctx: MainCtx) {
	const { quietNova } = ctx;
	describe("slash commands for the chat box (FOX-14)", () => {
		before(quietNova);
		let repo: string;
		let sessionId: string;
		const commandsOf = (id: string) => () =>
			ctx.device
				.request<SessionCommands, "session.commands">("session.commands", {
					sessionId: id,
				})
				.then((r) => r.commands);
		/** A session in `cwd` whose claude has started (its init line seen). */
		const sessionIn = async (cwd: string) => {
			const { sessionId: id } = await ctx.device.request<
				{ sessionId: string },
				"session.create"
			>("session.create", { cwd, prompt: "hi" });
			await waitFor(async () => {
				const h = await ctx.device.request<SessionHistory, "session.history">(
					"session.history",
					{ sessionId: id, fromSeq: 0 },
				);
				return h.events.some(
					(e) => (e.event as { type?: string }).type === "result",
				);
			}, "first turn done");
			return id;
		};

		before(async () => {
			repo = gitRepo(join(ctx.tmp, "fox"));
			mkdirSync(join(repo, ".claude", "commands"), { recursive: true });
			writeFileSync(join(repo, ".claude", "commands", "ticket-check.md"), "x");
			sessionId = await sessionIn(repo);
		});

		test("a / message loses its leading space on the way to claude (#14)", async () => {
			await ctx.device.request("session.send", {
				sessionId,
				text: "  /compact keep it short",
			});
			const text = await waitFor(async () => {
				const h = await ctx.device.request<SessionHistory, "session.history">(
					"session.history",
					{ sessionId, fromSeq: 0 },
				);
				const users = h.events
					.map(
						(e) =>
							e.event as {
								type?: string;
								message?: { content: { text?: string }[] };
							},
					)
					.filter((e) => e.type === "user");
				return users.length >= 2 && users[1].message?.content[0].text;
			}, "the slash message replayed");
			assert.equal(text, "/compact keep it short");
		});

		test("same cwd within 5 minutes: the list comes without spawning claude [FOX-14 AC4]", async () => {
			const first = await commandsOf(sessionId)();
			const names = first.map((x) => x.name);
			assert.ok(names.includes("ticket-check"), names.join(","));
			assert.ok(
				!names.includes("doctor") && !names.includes("color"),
				"no TUI-only commands",
			);
			const before = ctx.runner.slashProbes;
			assert.ok(before >= 1, "the first / probed");
			const again = await commandsOf(sessionId)();
			assert.ok(again.some((x) => x.name === "ticket-check"));
			// Another session in the same cwd.
			const other = await sessionIn(repo);
			await commandsOf(other)();
			assert.equal(
				ctx.runner.slashProbes,
				before,
				"no new claude for the same cwd",
			);
			// A different cwd does probe.
			const elsewhere = gitRepo(join(ctx.tmp, "elsewhere"));
			await commandsOf(await sessionIn(elsewhere))();
			assert.equal(ctx.runner.slashProbes, before + 1);
		});

		test("probe times out or fails: an error, and the session still talks [FOX-14 AC5]", async () => {
			for (const marker of [".fake-slash-hang", ".fake-slash-fail"]) {
				const dir = gitRepo(join(ctx.tmp, `broken${marker}`));
				writeFileSync(join(dir, marker), "");
				const id = await sessionIn(dir);
				await assert.rejects(
					commandsOf(id)(),
					marker.endsWith("hang") ? /timed out/ : /exited/,
				);
				// The session itself still talks (the page side: e2e-chat.test.ts).
				await ctx.device.request("session.send", {
					sessionId: id,
					text: "still here",
				});
				await waitFor(async () => {
					const h = await ctx.device.request<SessionHistory, "session.history">(
						"session.history",
						{ sessionId: id, fromSeq: 0 },
					);
					return h.events.some(
						(e) =>
							(e.event as { type?: string; result?: string }).result ===
							"echo: still here",
					);
				}, "reply after a failed probe");
			}
		});
	});
}
