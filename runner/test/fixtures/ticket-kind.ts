/**
 * FOX-104: tickets with a kind (feature | bug | refactor | docs) as the e2e
 * tests make and run them: drafts through a planner's real `ticket draft
 * create --kind`, a started ticket session (its init: argv, FOX_ env,
 * worktree), the spec hash as it was before kinds and with one, a stored
 * kind rewritten in hub.db behind the hub's back, and the 工單 detail's row
 * of one criterion.
 *
 * What these helpers assume of the feature: a ticket's kind reads as
 * `ticket.kind` (TicketStore.get, the admin API, `ticket show`); it is in
 * the ticket doc in hub.db or in a `kind` column of the tickets table
 * (storedKind / setStoredKind handle either); the spec hash covers
 * `{…spec, kind}` only when the kind is not feature (as FOX-97's images).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { canonicalJson, type SessionInfo, type Ticket } from "@fox/shared";
import type { Page } from "playwright";
import type { MainCtx } from "./e2e-main.ts";
import { sessionInit } from "./hub.ts";
import { ticketDetail } from "./tickets-ui.ts";
import { git, runnerCli, tamperTicket, waitFor } from "./util.ts";

export const KINDS = ["feature", "bug", "refactor", "docs"] as const;
export type Kind = (typeof KINDS)[number];

/** A ticket's kind as the hub gives it (undefined: none). */
export const kindOf = (t: unknown): string | undefined =>
	(t as { kind?: string } | undefined)?.kind;

/**
 * A draft made by the planner whose FOX_ env is `env`, with
 * `ticket draft create` flags (story on stdin), `--kind` when given.
 * Resolves with the CLI's result; `id` once it succeeded.
 */
export async function kindDraft(
	env: Record<string, string>,
	o: {
		title: string;
		criteria: string[];
		kind?: string;
		story?: string;
		weight?: "light" | "heavy";
	},
) {
	const r = await runnerCli(
		env,
		[
			"ticket",
			"draft",
			"create",
			"--title",
			o.title,
			"--story",
			"-",
			...o.criteria.flatMap((c) => ["--criterion", c]),
			"--weight",
			o.weight ?? "light",
			...(o.kind === undefined ? [] : ["--kind", o.kind]),
		],
		o.story ?? "As the owner I want this so that it is done.",
	);
	const id =
		r.code === 0 ? (JSON.parse(r.stdout) as { id: number }).id : undefined;
	return { ...r, id };
}

/** SHA-256 (base64url) over canonical JSON of the spec as signed before FOX-104 (no kind). */
export function specHashWithoutKind(t: Ticket) {
	return hashOf({
		title: t.title,
		repo: t.repo,
		story: t.story,
		acceptance: t.acceptance.map((c) => ({ id: c.id, text: c.text })),
		weight: t.weight,
	});
}

/** The same with `kind` in the signed spec (what a non-feature ticket signs). */
export function specHashWithKind(t: Ticket, kind: string) {
	return hashOf({
		title: t.title,
		repo: t.repo,
		story: t.story,
		acceptance: t.acceptance.map((c) => ({ id: c.id, text: c.text })),
		weight: t.weight,
		kind,
	});
}

const hashOf = (spec: unknown) =>
	createHash("sha256").update(canonicalJson(spec)).digest("base64url");

/**
 * Rewrites ticket `id`'s stored kind in hub.db behind the hub's back
 * (undefined: no kind at all, as a row from before FOX-104).
 */
export function setStoredKind(
	dbPath: string,
	id: number,
	kind: string | undefined,
) {
	tamperTicket(dbPath, id, (t) => {
		const doc = t as unknown as Record<string, unknown>;
		if (kind === undefined) delete doc.kind;
		else doc.kind = kind;
	});
}

/**
 * Approves ticket `id` (the device signs) and starts it on the NOVA runner
 * as 開工 does; resolves with its session, init line and worktree path once
 * claude has started.
 */
export async function startKindTicket(
	ctx: MainCtx,
	repo: string,
	id: number,
	opts: { approve?: boolean } = {},
) {
	if (opts.approve !== false) await ctx.approve(id);
	// The runner may be starting another ticket meanwhile: try again.
	const ack = await waitFor(async () => {
		const r = await ctx.device.command("session.create", {
			cwd: repo,
			prompt: "go",
			ticket: id,
		});
		return /another ticket is starting/.test(r.error ?? "") ? undefined : r;
	}, `start ticket ${id}`);
	assert.equal(ack.ok, true, ack.error ?? "");
	const sessionId = (ack.result as { sessionId: string }).sessionId;
	const init = await sessionInit(ctx.device, sessionId);
	const wt = (
		await ctx.device.request<{ sessions: SessionInfo[] }, "session.list">(
			"session.list",
			{},
		)
	).sessions.find((x) => x.sessionId === sessionId)?.worktree;
	assert.ok(wt, "the ticket session has a worktree");
	const wtPath = git(repo, "worktree", "list", "--porcelain")
		.split("\n\n")
		.find((b) => b.includes(`branch refs/heads/${wt.branch}`))
		?.split("\n")[0]
		.slice("worktree ".length) as string;
	return { sessionId, init, env: init.foxEnv, wtPath, base: wt.base };
}

/** `ticket ac …` as a session with FOX_ env `env` runs it. */
export const ticketAc = (env: Record<string, string>, args: string[]) =>
	runnerCli(env, ["ticket", "ac", ...args]);

/** The 工單 detail's row of criterion `ac` (its line starts with the id). */
export const criterionRow = (page: Page, ac: string) =>
	ticketDetail(page)
		.locator("li")
		.filter({ hasText: new RegExp(`^\\s*${ac}\\b`) });
