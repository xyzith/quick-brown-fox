/**
 * FOX-175 helpers: Grok agents run by the fake Grok CLI (fake-grok.mjs, whose
 * header lists its prompt commands) on the finish-world.ts runners.
 */
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RunnerId, SessionInfo } from "@fox/shared";
import type { Locator, Page } from "playwright";
import type { DeviceClient } from "../../src/devtools/device.ts";
import { controlSocket } from "../../src/paths.ts";
import type { RunnerOptions } from "../../src/runner.ts";
import { gateAccount, gateRunner } from "./agent-gates.ts";
import {
	agentPage,
	agentPut,
	agentSection,
	agentTab,
	agentViews,
} from "./agents.ts";
import type { AdminPage } from "./browser.ts";
import { listedOn } from "./cancel-cleanup.ts";
import { type FinishWorld, finishWorld } from "./finish-world.ts";
import { jsonLines } from "./turns.ts";
import { sleep, waitFor } from "./util.ts";

export const FAKE_GROK = fileURLToPath(
	new URL("./fake-grok.mjs", import.meta.url),
);

/** An agent's GROK_HOME on `role`. */
export const grokHome = (w: FinishWorld, role: RunnerId, agent: string) =>
	join(w.paths[role].stateDir, "agents", agent, "grok");

/** Who a login is: Grok may name neither. */
export interface GrokWho {
	user_id?: string;
	email?: string;
}

/** The owner approves the device code the fake's login waits on. */
export const grokApprove = (home: string, who: GrokWho) =>
	writeFile(join(home, "fake-approve.json"), JSON.stringify(who));

/** `role` started with its first agent (claude, logged in) and the fake Grok CLI. */
export const grokRunner = (
	w: FinishWorld,
	role: RunnerId,
	o: Partial<RunnerOptions> = {},
) =>
	gateRunner(w, role, [gateAccount(role === "nova" ? "1" : "2")], {
		grok: FAKE_GROK,
		...o,
	});

/** Adds a Grok agent to `role`, logged in as `who` without the login flow; its id. */
export async function grokAgent(
	w: FinishWorld,
	d: DeviceClient,
	role: RunnerId,
	who: GrokWho = { user_id: `user-${role}`, email: `${role}@example.com` },
) {
	const a = await d.command("agent.add", { kind: "grok" }, 5000, role);
	assert.equal(a.ok, true, `agent.add grok on ${role}: ${a.error}`);
	const id = (a.result as { agent: string }).agent;
	const home = grokHome(w, role, id);
	await mkdir(home, { recursive: true, mode: 0o700 });
	await writeFile(
		join(home, "auth.json"),
		JSON.stringify({
			"https://auth.x.ai::fake-client": {
				...who,
				refresh_token: "fake-refresh",
				expires_at: new Date(Date.now() + 6 * 3_600_000).toISOString(),
			},
		}),
		{ mode: 0o600 },
	);
	await waitFor(
		() =>
			agentViews(d, role)?.find((v) => v.id === id)?.claude?.loggedIn === true,
		`${role}/${id} logged in`,
		5000,
	);
	await agentPut(w.http, role, id, { tickets: true, chat: true });
	return id;
}

/** The signed `agent.label {agent, label}`. */
export async function grokLabel(
	d: DeviceClient,
	role: RunnerId,
	agent: string,
	label: string,
) {
	const a = await d.command("agent.label", { agent, label }, 5000, role);
	assert.equal(a.ok, true, `agent.label on ${role}: ${a.error}`);
}

/** The message runs of the Grok CLI under `home`, in order. */
export async function grokRuns(
	home: string,
): Promise<{ argv: string[]; cwd: string; prompt: string }[]> {
	const raw = await readFile(join(home, "fake-runs.jsonl"), "utf8").catch(
		() => "",
	);
	return jsonLines(raw) as { argv: string[]; cwd: string; prompt: string }[];
}

/** Session `id` as `role` lists it. */
export async function grokSession(
	d: DeviceClient,
	role: RunnerId,
	id: string,
): Promise<SessionInfo | undefined> {
	return (await listedOn(d, role)).find((s) => s.sessionId === id);
}

// ---- the page ----

/** A page paired with `role`. */
export const grokPage = (w: FinishWorld, role: RunnerId): Promise<AdminPage> =>
	agentPage(w.http, controlSocket(w.paths[role]), role);

/** A world whose NOVA has a logged-in Grok agent, and a page paired with it. */
export async function grokStart() {
	const w = await finishWorld({ order: ["nova", "rho"] });
	const { d } = await grokRunner(w, "nova");
	const agent = await grokAgent(w, d, "nova");
	return { w, d, agent, admin: await grokPage(w, "nova") };
}

const chatTab = (page: Page) => page.locator("fox-app main > fox-chat");
/** The open chat's pane. */
export const grokPane = (page: Page) =>
	chatTab(page).locator("section.pane.chat");
/** An assistant message holding `text` in the open chat. */
export const grokSays = (page: Page, text: string | RegExp) =>
	grokPane(page).locator(".items .msg.assistant").filter({ hasText: text });

/** Waits for an assistant message holding `text`; else says what the chat shows. */
export async function grokReply(page: Page, text: string | RegExp) {
	const l = grokSays(page, text).first();
	try {
		await l.waitFor({ timeout: 8000 });
	} catch {
		const shown = await grokPane(page)
			.locator(".items")
			.textContent({ timeout: 1000 })
			.catch(() => "no chat");
		assert.fail(`no reply ${text}; the chat shows: ${shown}`);
	}
	return l;
}

type GrokMode = "plain" | "worktree" | "manager" | "planner";

/** New chat on NOVA with `agent` in `mode`, `prompt` first; its session id once its chat is open. */
export async function grokNewChat(
	page: Page,
	agent: string,
	prompt: string,
	mode: GrokMode = "plain",
) {
	await agentTab(page, "Chat");
	await chatTab(page).getByRole("button", { name: "+ New chat" }).click();
	const form = chatTab(page).locator("section.pane.new");
	await form.locator("select[name=runner]").selectOption("nova");
	await form.getByLabel("Agent").selectOption(agent, { timeout: 5000 });
	await form.locator("select[name=mode]").selectOption(mode);
	await form.getByLabel("Prompt").fill(prompt);
	await form.locator('button[type="submit"]').click();
	return (await waitFor(
		() => /#\/chat\/([0-9a-f-]{36})$/.exec(page.url())?.[1],
		"the new chat opens",
		8000,
	)) as string;
}

/** Sends `text` in the open chat, whether its button says Send or, for an ended session, Resume. */
export async function grokSend(page: Page, text: string) {
	const box = grokPane(page).locator(".composer textarea");
	await box.fill(text, { timeout: 5000 });
	await grokPane(page).locator("button.send").click({ timeout: 5000 });
}

/** Waits until session `id` has ended its turn. */
export const grokIdle = (d: DeviceClient, role: RunnerId, id: string) =>
	waitFor(
		async () => {
			const s = await grokSession(d, role, id);
			return s && !s.busy && !s.setup && s.doneAt;
		},
		`${id}'s turn ended`,
		8000,
	);

/**
 * `agent`'s section on `card` says its quota is used up, with one of the
 * times `when` gives (asked at each look: the text of a time changes at
 * midnight), and shows no percentage.
 */
export async function grokUsedUp(
	card: Locator,
	agent: string,
	when: () => string[],
) {
	const section = agentSection(card, agent);
	let text = "";
	for (const end = performance.now() + 5000; ; await sleep(50)) {
		text = (await section.textContent({ timeout: 2000 })) ?? "";
		if (when().some((t) => text.includes(`Quota used up, retry at ${t}`)))
			break;
		if (performance.now() > end)
			assert.fail(
				`${agent} shows "Quota used up, retry at ${when().join(" or ")}": ${text}`,
			);
	}
	assert.equal(
		await section.locator(".quota-pct").count(),
		0,
		"no percentage for Grok",
	);
}
