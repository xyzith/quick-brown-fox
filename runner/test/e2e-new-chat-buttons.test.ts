/**
 * FOX-254: starting a chat and starting a ticket look different: + New chat
 * is outlined, + New ticket solid, and the New chat form's submit button
 * follows its Mode. One hub, runner and paired page in headless Chromium.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Locator, Page } from "playwright";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	repoAdded,
	repoPage,
	repoRunner,
	repoSetup,
	repoTeardown,
	repoWorld,
} from "./fixtures/repo-world.ts";
import { button, ticketList, ticketNew } from "./fixtures/tickets-ui.ts";
import { waitFor } from "./fixtures/util.ts";

const APP = { name: "demo-app", path: "work/demo-app" };
let page: Page;

before(async () => {
	await repoSetup("fox-e2e-new-chat-buttons-", { web: true });
	const w = await repoWorld({ clone: [APP.path] });
	await repoAdded(w, { ...APP, url: w.up });
	await repoRunner(w);
	page = await repoPage(w);
});
after(async () => {
	await repoTeardown();
	await closeBrowser();
});

/** How a button looks while nothing points at it. */
async function look(b: Locator): Promise<string> {
	await page.mouse.move(0, 0);
	const s = await b.evaluate((e) => {
		const c = getComputedStyle(e);
		return {
			primary: e.classList.contains("primary"),
			clear: c.backgroundColor === "rgba(0, 0, 0, 0)",
			framed: c.borderTopStyle === "solid" && c.borderTopWidth !== "0px",
		};
	});
	if (s.primary && !s.clear) return "solid";
	if (!s.primary && s.clear && s.framed) return "outlined";
	return JSON.stringify(s);
}

const form = () => page.locator("fox-app main > fox-chat section.pane.new");
const mode = () => form().locator("select[name=mode]");
const submit = () => form().locator('button[type="submit"]');
const openForm = async () => {
	await page.goto("/admin#/chat/new");
	await form().waitFor({ timeout: 10_000 });
};

/** The form's submit button now: its text and look. */
const submitIs = async (text: string, as: "solid" | "outlined") => {
	assert.equal((await submit().textContent())?.trim(), text);
	assert.equal(await look(submit()), as, `${text} is ${as}`);
};

describe("New chat and New ticket look different (FOX-254)", () => {
	test("+ New ticket and its Start planning are solid primary buttons, + New chat is outlined [FOX-254 AC7]", async () => {
		await page.goto("/admin#/tickets");
		const ticket = button(ticketList(page), "+ New ticket");
		await ticket.waitFor({ timeout: 10_000 });
		assert.equal(await look(ticket), "solid");
		await ticket.click();
		const plan = button(ticketNew(page), "Start planning");
		await plan.waitFor({ timeout: 10_000 });
		assert.equal(await look(plan), "solid");
		await page.goto("/admin#/chat");
		const chat = button(page.locator("fox-app main > fox-chat"), "+ New chat");
		await chat.waitFor({ timeout: 10_000 });
		assert.equal(await look(chat), "outlined");
	});

	test("the New chat form's submit follows Mode: Plain an outlined Start plain chat, Planner a solid Start planning, Own worktree and Manager a solid Start [FOX-254 AC8]", async () => {
		await openForm();
		for (const [value, text, as] of [
			["plain", "Start plain chat", "outlined"],
			["planner", "Start planning", "solid"],
			["worktree", "Start", "solid"],
			["manager", "Start", "solid"],
			["plain", "Start plain chat", "outlined"],
		] as const) {
			await mode().selectOption(value);
			await submitIs(text, as);
		}
	});

	test("after a chat started with Mode Plain, the form opened again after a reload has Mode Plain and an outlined Start plain chat from the start [FOX-254 AC9]", async () => {
		await openForm();
		await mode().selectOption("planner");
		await mode().selectOption("plain");
		await form().locator("textarea[name=prompt]").fill("a small talk");
		await submit().click();
		await waitFor(
			async () => /#\/chat\/(?!new)./.test(page.url()),
			"the new chat opens",
			10_000,
		);
		await openForm();
		await page.reload();
		await form().waitFor({ timeout: 10_000 });
		assert.equal(await mode().inputValue(), "plain");
		await submitIs("Start plain chat", "outlined");
	});
});
