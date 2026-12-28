/**
 * FOX-85 end to end in headless Chromium: the Lucide sprite icons that
 * replace the Unicode icon characters. One hub with web build and a ticket
 * store, a NOVA runner with the fake claude, the page paired with it, and a
 * DeviceClient to start the chat session. The icons come from the hub's
 * own /admin/assets/<v>/icons.svg (no other origin, the CSP unchanged); the
 * back buttons, 圖片, the thumbnail's and <fox-tag>'s remove buttons, the
 * multi-select's arrow and the listbox's check show an <svg><use> of the
 * right icon and still work as before; an icon takes its button's colour.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	generateSigningKey,
	type Repo,
	type SessionHistory,
	type SigningKey,
} from "@fox/shared";
import type { Locator, Page } from "playwright";
import { RunnerStore } from "../../hub/src/runners.ts";
import { TicketStore } from "../../hub/src/tickets.ts";
import type { DeviceClient } from "../src/devtools/device.ts";
import { controlSocket, type RunnerPaths } from "../src/paths.ts";
import { Runner } from "../src/runner.ts";
import { loadOrCreateRunnerKey } from "../src/store.ts";
import { jwt, ownerHeaders, TEAM } from "./fixtures/access.ts";
import {
	type AdminPage,
	buildWeb,
	closeBrowser,
	launchBrowser,
	openAdmin,
	pairInPage,
	webDirs,
} from "./fixtures/browser.ts";
import { connectDevice, startHub, type TestHub } from "./fixtures/hub.ts";
import { msBox, msClick, msList, msOption } from "./fixtures/multi-select.ts";
import { png } from "./fixtures/png.mjs";
import { tagsReady } from "./fixtures/tag.ts";
import {
	button,
	openTicket,
	reloadTickets,
	ticketDetail,
	ticketForm,
	ticketList,
	ticketNew,
	ticketsTab,
} from "./fixtures/tickets-ui.ts";
import { gitRepo, sleep, waitFor } from "./fixtures/util.ts";

const FAKE = fileURLToPath(
	new URL("./fixtures/fake-claude.mjs", import.meta.url),
);
/** The /admin CSP before FOX-85 (the fake Access team as the frame origin); FOX-85 must not change it. */
const CSP = [
	"default-src 'self'",
	`frame-src 'self' ${new URL(TEAM).origin}`,
	"script-src 'self'",
	"style-src 'self'",
	"connect-src 'self'",
	"img-src 'self' data:",
	"base-uri 'none'",
	"form-action 'none'",
	"frame-ancestors 'none'",
].join("; ");
/** Unicode characters used as icons before FOX-85. */
const ICON_CHARS = /[‹›✕×▾▴✓✔✖✗▸▹◂▼▲▶◀]/;
/** An icon's <use href>: the hub's own versioned sprite, fragment = the Lucide name. */
const spriteHref = (name: string) =>
	new RegExp(`^/admin/assets/[^/]+/icons\\.svg#${name}$`);

let tmp: string;
let repo: string;
let http: string;
let tickets: TicketStore;
let server: TestHub["server"] | undefined;
let made: TestHub["made"] | undefined;
let runner: Runner | undefined;
let device: DeviceClient | undefined;
let admin: AdminPage | undefined;
let web: Awaited<ReturnType<typeof webDirs>> | undefined;
let sessionId: string | undefined;

before(async () => {
	tmp = await mkdtemp(join(tmpdir(), "fox-e2e-icons-"));
	repo = await gitRepo(join(tmp, "repo"));
	const repos: Repo[] = [{ name: "fox", path: repo }];
	const store = new RunnerStore(join(tmp, "hub.db"));
	tickets = new TicketStore(join(tmp, "tickets.db"), undefined, repos);
	web = await webDirs();
	const built = buildWeb(web);
	const hub = await startHub({
		web,
		runners: store,
		tickets,
		repos,
		log: () => {},
	});
	server = hub.server;
	made = hub.made;
	http = hub.http;
	const paths: RunnerPaths = {
		configDir: join(tmp, "config"),
		stateDir: join(tmp, "state"),
	};
	await mkdir(paths.configDir, { recursive: true, mode: 0o700 });
	await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
	await writeFile(
		join(paths.stateDir, "settings.json"),
		JSON.stringify({ autoStart: false }),
		{ mode: 0o600 },
	);
	const deviceKey: SigningKey = await generateSigningKey();
	await writeFile(
		join(paths.configDir, "devices.json"),
		JSON.stringify([
			{ kid: deviceKey.kid, pub: deviceKey.pub, name: "cli", pairedAt: "x" },
		]),
		{ mode: 0o600 },
	);
	const runnerKey = await loadOrCreateRunnerKey(paths.configDir);
	store.add(runnerKey.pub, "NOVA", "nova");
	runner = new Runner({
		paths,
		hubUrl: `${hub.base}/runner/ws`,
		hubHeaders: async () => ({
			"Cf-Access-Jwt-Assertion": await jwt(
				{ common_name: "fox.access" },
				"aud-runner",
			),
		}),
		claude: { bin: process.execPath, prefixArgs: [FAKE] },
		log: () => {},
		selfCheckIntervalMs: 60_000,
	});
	await runner.start();
	device = await connectDevice(hub.base, deviceKey, runnerKey.pub);
	await built;
	await launchBrowser().catch(() => {});
	try {
		admin = await openAdmin(http, ownerHeaders);
		await pairInPage(admin.page, controlSocket(paths), "Playwright FOX-85");
		await admin.page.locator("nav.tabs").waitFor({ state: "visible" });
	} catch {
		// Each test fails on its own (launchBrowser says why).
	}
});

after(async () => {
	await admin?.context.close();
	await closeBrowser();
	device?.close();
	await runner?.stop();
	made?.close();
	server?.close();
	if (tmp) await rm(tmp, { recursive: true, force: true });
	if (web) await rm(web.distDir, { recursive: true, force: true });
});

/** A browser test: without Chromium it fails with the install command. */
const btest = (name: string, fn: (page: Page) => Promise<void>) =>
	test(name, async () => {
		await launchBrowser();
		assert.ok(admin, "the page paired in before()");
		const page = admin.page;
		const size = page.viewportSize();
		try {
			await fn(page);
		} finally {
			if (size) await page.setViewportSize(size);
			await page.evaluate(() => document.getElementById("fox85")?.remove());
		}
		await sleep(100);
		const errors = admin.errors.splice(0);
		assert.deepEqual(errors, []);
	});

const dev = () => device as DeviceClient;

/** The one chat session (made on first use). */
async function session(): Promise<string> {
	if (sessionId) return sessionId;
	const { sessionId: id } = await dev().request<
		{ sessionId: string },
		"session.create"
	>("session.create", { cwd: repo, prompt: "FOX-85 icons" });
	await waitFor(
		async () =>
			(
				await dev().request<SessionHistory, "session.history">(
					"session.history",
					{ sessionId: id, fromSeq: 0 },
				)
			).events.some((e) => (e.event as { type?: string }).type === "result"),
		"first result",
	);
	sessionId = id;
	return id;
}

const tab = (page: Page, name: string) =>
	page.locator("nav.tabs").getByRole("button", { name, exact: true });
const chat = (page: Page) => page.locator("fox-app main > fox-chat");
const pane = (page: Page) => chat(page).locator("section.pane.chat");
const attachButton = (page: Page) =>
	pane(page).locator(".composer fox-attach button.attach");
const fileInput = (page: Page) =>
	pane(page).locator('.composer fox-attach input[type="file"]');
const thumbs = (page: Page) =>
	pane(page).locator(".composer fox-attach img.thumb");

/** The chat tab with the session's pane open. */
async function openSession(page: Page) {
	const id = await session();
	await tab(page, "Chat").click();
	await chat(page).waitFor();
	await chat(page).locator(`button.session[data-session="${id}"]`).click();
	await pane(page).waitFor();
}

/** What an element shows: its text, and each <svg> in it (class, aria-hidden, the <use href>). */
const iconsIn = (l: Locator) =>
	l.evaluate((e) => ({
		text: (e.textContent ?? "").trim(),
		svgs: [...e.querySelectorAll("svg")].map((s) => ({
			cls: s.getAttribute("class") ?? "",
			hidden: s.getAttribute("aria-hidden"),
			href: s.querySelector("use")?.getAttribute("href") ?? "",
		})),
	}));

/** `l` shows exactly one sprite icon `name` (aria-hidden), and `text` with no Unicode icon character. */
async function assertIcon(
	l: Locator,
	name: string,
	text: string,
	what: string,
) {
	const got = await iconsIn(l);
	assert.equal(got.svgs.length, 1, `${what}: one svg (${JSON.stringify(got)})`);
	assert.match(got.svgs[0].href, spriteHref(name), `${what}: ${name}`);
	assert.equal(got.svgs[0].hidden, "true", `${what}: the svg is aria-hidden`);
	assert.ok(got.svgs[0].cls.split(/\s+/).includes("icon"), `${what}: svg.icon`);
	assert.equal(got.text, text, `${what}: text`);
	assert.doesNotMatch(got.text, ICON_CHARS, `${what}: no Unicode icon`);
}

/** Puts `html` in a fixed box (#fox85) at the page's top left. */
const addFixed = (page: Page, html: string) =>
	page.evaluate((h) => {
		document.getElementById("fox85")?.remove();
		const wrap = document.createElement("div");
		wrap.id = "fox85";
		wrap.style.position = "fixed";
		wrap.style.top = "8px";
		wrap.style.left = "8px";
		wrap.style.width = "320px";
		wrap.style.zIndex = "1000";
		wrap.innerHTML = h;
		document.body.append(wrap);
	}, html);

/** A stand-alone <fox-multi-select> with three options in #fox85. */
async function addMultiSelect(page: Page): Promise<Locator> {
	await addFixed(page, "");
	await page.evaluate(() => {
		const ms = document.createElement("fox-multi-select") as HTMLElement & {
			options: { value: string; label: string }[];
			label: string;
		};
		ms.options = ["A", "B", "C"].map((l) => ({ value: l, label: `Opt ${l}` }));
		ms.label = "FOX-85 list";
		document.getElementById("fox85")?.append(ms);
	});
	return page.locator("#fox85 fox-multi-select");
}

/** `<fox-tag removable>Foo</fox-tag>` in #fox85; its fox-tag-remove events count in window.__fox85. */
async function addTag(page: Page): Promise<Locator> {
	await addFixed(page, "<fox-tag removable>Foo</fox-tag>");
	await page.evaluate(() => {
		const w = window as unknown as { __fox85: number };
		w.__fox85 = 0;
		document
			.querySelector("#fox85 fox-tag")
			?.addEventListener("fox-tag-remove", () => w.__fox85++);
	});
	await tagsReady(page);
	return page.locator("#fox85 fox-tag");
}
const tagRemoves = (page: Page) =>
	page.evaluate(() => (window as unknown as { __fox85: number }).__fox85);

/** The arrow's icon name in a multi-select ("" when it has none). */
const arrowIcon = (ms: Locator) =>
	ms
		.locator(".ms-arrow")
		.evaluate(
			(a) =>
				/#([^#]+)$/.exec(
					a.querySelector("use")?.getAttribute("href") ?? "",
				)?.[1] ?? "",
		);
async function assertArrow(ms: Locator, name: string, what: string) {
	await waitFor(
		async () => (await arrowIcon(ms)) === name,
		`${what}: arrow ${name}`,
		3000,
	).catch(async () =>
		assert.fail(
			`${what}: arrow shows ${JSON.stringify(await arrowIcon(ms))}, not ${name}`,
		),
	);
	assert.doesNotMatch(
		(await ms.locator(".ms-arrow").textContent()) ?? "",
		ICON_CHARS,
		`${what}: no Unicode arrow`,
	);
}

/** Every <svg><use> on the page (shadow roots too) whose sprite symbol has been drawn (a non-empty box). */
const drawnIcons = (page: Page) =>
	page.evaluate(`(() => {
		const all = [];
		const walk = (root) => {
			for (const e of root.querySelectorAll("*")) {
				if (e.localName === "use") all.push(e);
				if (e.shadowRoot) walk(e.shadowRoot);
			}
		};
		walk(document);
		return all.filter((u) => { const b = u.getBBox(); return b.width > 0 && b.height > 0; }).map((u) => u.getAttribute("href"));
	})()`) as Promise<string[]>;

/** dom.js's icon(name), imported next to the page's app.js, as outerHTML. */
const iconHtml = (page: Page, name: string) =>
	page.evaluate(async (n) => {
		const app = document.querySelector<HTMLScriptElement>(
			'script[type="module"][src*="/app.js"]',
		);
		const dom = (await import(
			(app as HTMLScriptElement).src.replace(/app\.js$/, "dom.js")
		)) as { icon?: (n: string) => SVGSVGElement };
		if (typeof dom.icon !== "function") throw new Error("dom.js has no icon()");
		return dom.icon(n).outerHTML;
	}, name);

describe("icons from the hub's own sprite (FOX-85)", () => {
	btest(
		"icons load only from /admin/assets on the hub itself: every request is same-origin under /admin, the sprite is fetched and drawn, the CSP is unchanged, no CSP violation [FOX-85 AC3]",
		async (page) => {
			const urls: string[] = [];
			const onRequest = (r: { url(): string }) => urls.push(r.url());
			page.context().on("request", onRequest);
			try {
				const res = await page.reload();
				assert.equal(res?.headers()["content-security-policy"], CSP);
				await page.locator("nav.tabs").waitFor({ state: "visible" });
				await openSession(page);
				await page.setViewportSize({ width: 390, height: 800 });
				await pane(page).locator("button.back").waitFor();
				await page.setViewportSize({ width: 1280, height: 800 });
				await reloadTickets(page);
				await ticketList(page).locator("fox-multi-select").waitFor();
				await addTag(page);
				const drawn = await waitFor(
					async () => {
						const d = await drawnIcons(page);
						return d.length > 0 && d;
					},
					"a sprite icon drawn",
					5000,
				).catch(() => [] as string[]);
				assert.ok(drawn.length > 0, "some icon is drawn from the sprite");
				for (const h of drawn)
					assert.match(h ?? "", /^\/admin\/assets\/[^/]+\/icons\.svg#/);
			} finally {
				page.context().off("request", onRequest);
			}
			assert.ok(urls.length > 0);
			for (const u of urls) {
				if (u.startsWith("data:")) continue;
				const url = new URL(u);
				assert.equal(url.origin, http, `same origin: ${u}`);
				assert.match(url.pathname, /^\/admin(\/|$)/, `under /admin: ${u}`);
			}
			assert.ok(
				urls.some((u) =>
					/^\/admin\/assets\/[^/]+\/icons\.svg$/.test(new URL(u).pathname),
				),
				`the sprite came from /admin/assets: ${urls.join("\n")}`,
			);
			// The header straight from the hub, too.
			const r = await fetch(`${http}/admin`, { headers: await ownerHeaders() });
			assert.equal(r.headers.get("content-security-policy"), CSP);
		},
	);
});

describe("the Unicode icons are Lucide icons, behaving as before (FOX-85)", () => {
	btest(
		"chat: the back button shows chevron-left and still goes back to the list; 圖片 shows image + 圖片 and still opens the file picker [FOX-85 AC4]",
		async (page) => {
			await openSession(page);
			await page.setViewportSize({ width: 390, height: 800 });
			const back = pane(page).locator("button.back");
			await back.waitFor();
			await assertIcon(back, "chevron-left", "", "chat back");
			await assertIcon(attachButton(page), "image-plus", "", "attach");
			assert.equal(
				await attachButton(page).getAttribute("aria-label"),
				"Attach image",
			);
			const chooser = page.waitForEvent("filechooser", { timeout: 5000 });
			await attachButton(page).click();
			await chooser;
			await back.click();
			await waitFor(
				async () => (await page.evaluate(() => location.hash)) === "#/chat",
				"back to #/chat",
				5000,
			);
			// The session list shows again (hidden while a pane is open on a narrow screen).
			await chat(page)
				.locator(`button.session[data-session="${await session()}"]`)
				.waitFor({ state: "visible", timeout: 5000 });
		},
	);

	btest(
		"the 工單 tab: ticket-new, ticket-detail and ticket-form back buttons show chevron-left and still go back; 回工單列表 shows chevron-left + its text and still goes to the list [FOX-85 AC4]",
		async (page) => {
			const id = tickets.create(
				{
					title: "FOX-85 圖示",
					repo: "fox",
					story: "身為擁有者，我想要圖示。",
					acceptance: ["Given 圖示, When 看, Then 有"],
				},
				"user",
			).id;
			try {
				// ＋ 新工單 → its back.
				await reloadTickets(page);
				await button(ticketList(page), "+ New ticket").click();
				await ticketNew(page).waitFor();
				await page.setViewportSize({ width: 390, height: 800 });
				const newBack = ticketNew(page).locator("button.back");
				await assertIcon(newBack, "chevron-left", "", "ticket-new back");
				await newBack.click();
				await ticketNew(page).waitFor({ state: "detached", timeout: 5000 });
				await page.setViewportSize({ width: 1280, height: 800 });

				// The detail → its back.
				await openTicket(page, id);
				await page.setViewportSize({ width: 390, height: 800 });
				const detailBack = ticketDetail(page).locator("button.back").first();
				await assertIcon(detailBack, "chevron-left", "", "ticket-detail back");
				await detailBack.click();
				await ticketDetail(page).waitFor({ state: "detached", timeout: 5000 });
				await page.setViewportSize({ width: 1280, height: 800 });

				// The draft editor → its back.
				await openTicket(page, id);
				await button(ticketDetail(page), "Edit").click();
				await ticketForm(page).waitFor();
				await page.setViewportSize({ width: 390, height: 800 });
				const formBack = ticketForm(page).locator("button.back");
				await assertIcon(formBack, "chevron-left", "", "ticket-form back");
				await formBack.click();
				await ticketForm(page).waitFor({ state: "detached", timeout: 5000 });
				await page.setViewportSize({ width: 1280, height: 800 });

				// A ticket that is not there: 回工單列表.
				await page.evaluate(() => {
					location.hash = "#/tickets/FOX-99999";
				});
				const link = ticketsTab(page).locator("section.pane.missing a.link");
				await link.waitFor();
				await assertIcon(
					link,
					"chevron-left",
					"Back to tickets",
					"Back to tickets",
				);
				await link.click();
				await waitFor(
					async () =>
						(await page.evaluate(() => location.hash)) === "#/tickets",
					"back to #/tickets",
					5000,
				);
				await ticketList(page).waitFor();
				// The missing ticket's load is a 404 on purpose.
				await sleep(100);
				admin?.errors.splice(
					0,
					admin.errors.length,
					...admin.errors.filter((e) => !/status of 404/.test(e)),
				);
			} finally {
				tickets.setStatusByUser(id, "cancelled");
			}
		},
	);

	btest(
		"a thumbnail's remove button shows the x icon, no ✕, and still removes that image [FOX-85 AC4]",
		async (page) => {
			await openSession(page);
			await fileInput(page).setInputFiles({
				name: "fox85.png",
				mimeType: "image/png",
				buffer: png(0),
			});
			await thumbs(page).waitFor();
			const remove = pane(page).locator(
				".composer fox-attach button.remove.icon",
			);
			await assertIcon(remove, "x", "", "thumb remove");
			await remove.click();
			await thumbs(page).waitFor({ state: "detached", timeout: 5000 });
		},
	);

	btest(
		"<fox-tag removable>'s remove button (shadow) shows the x icon, no ×, and still fires fox-tag-remove on click, Enter and Space [FOX-85 AC4]",
		async (page) => {
			const tag = await addTag(page);
			const x = tag.locator("button.x");
			await assertIcon(x, "x", "", "fox-tag remove");
			await x.click();
			assert.equal(await tagRemoves(page), 1, "click");
			await x.focus();
			await page.keyboard.press("Enter");
			assert.equal(await tagRemoves(page), 2, "Enter");
			await page.keyboard.press(" ");
			assert.equal(await tagRemoves(page), 3, "Space");
		},
	);

	btest(
		"<fox-multi-select>'s arrow (shadow) is chevron-down closed and chevron-up open, by click and by keyboard; the listbox's check icon shows only on chosen rows [FOX-85 AC4]",
		async (page) => {
			const ms = await addMultiSelect(page);
			await assertArrow(ms, "chevron-down", "closed");
			await msClick(ms);
			await msList(ms).waitFor();
			await assertArrow(ms, "chevron-up", "opened by a click");
			await msClick(ms);
			await msList(ms).waitFor({ state: "hidden" });
			await assertArrow(ms, "chevron-down", "closed by a click");
			await msBox(ms).focus();
			await msBox(ms).press("ArrowDown");
			await msList(ms).waitFor();
			await assertArrow(ms, "chevron-up", "opened by ↓");
			await msBox(ms).press("Escape");
			await msList(ms).waitFor({ state: "hidden" });
			await assertArrow(ms, "chevron-down", "closed by Esc");

			// The check: each row has the check icon, shown only when chosen.
			await msClick(ms);
			await msOption(ms, "Opt B").click();
			const rows = ms.locator("fox-listbox [role=option]");
			assert.equal(await rows.count(), 3);
			for (let i = 0; i < 3; i++) {
				const check = rows.nth(i).locator(".lb-check");
				await assertIcon(check, "check", "", `row ${i} check`);
				assert.equal(
					await check.isVisible(),
					i === 1,
					`row ${i}: check ${i === 1 ? "shown" : "hidden"}`,
				);
			}
			await msBox(ms).press("Escape");
		},
	);
});

describe("an icon takes its button's colour and has a name to go by (FOX-85)", () => {
	btest(
		"an icon in a danger and a primary button has the button's text colour (currentColor), shown and on hover [FOX-85 AC5]",
		async (page) => {
			await reloadTickets(page);
			await addFixed(page, "");
			await page.evaluate(async () => {
				const app = document.querySelector<HTMLScriptElement>(
					'script[type="module"][src*="/app.js"]',
				);
				const dom = (await import(
					(app as HTMLScriptElement).src.replace(/app\.js$/, "dom.js")
				)) as { icon?: (n: string) => SVGSVGElement };
				if (typeof dom.icon !== "function")
					throw new Error("dom.js has no icon()");
				for (const cls of ["danger", "primary"]) {
					const b = document.createElement("button");
					b.type = "button";
					b.className = cls;
					b.append(dom.icon("x"), cls);
					document.getElementById("fox85")?.append(b);
				}
			});
			const colours = (b: Locator) =>
				b.evaluate((e) => ({
					button: getComputedStyle(e).color,
					svg: getComputedStyle(e.querySelector("svg") as Element).color,
				}));
			const seen: Record<string, string> = {};
			for (const cls of ["danger", "primary"]) {
				const b = page.locator(`#fox85 button.${cls}`);
				const shown = await colours(b);
				assert.equal(shown.svg, shown.button, `${cls}: shown`);
				seen[cls] = shown.button;
				await b.hover();
				const hovered = await colours(b);
				assert.equal(hovered.svg, hovered.button, `${cls}: hover`);
				await page.mouse.move(0, 799);
			}
			assert.notEqual(seen.danger, seen.primary, "the two variants differ");
		},
	);

	btest(
		"icon-only buttons are found by role and name (拿掉這張, 移除 Foo) and their svg is aria-hidden; icon() gives <svg class=icon aria-hidden=true><use href=sprite#name> [FOX-85 AC6]",
		async (page) => {
			const html = await iconHtml(page, "chevron-left");
			const probe = await page.evaluate((h) => {
				const t = document.createElement("template");
				t.innerHTML = h;
				const s = t.content.firstElementChild as Element;
				return {
					tag: s.localName,
					ns: s.namespaceURI,
					cls: s.getAttribute("class"),
					hidden: s.getAttribute("aria-hidden"),
					href: s.querySelector("use")?.getAttribute("href") ?? "",
					fill: s.getAttribute("fill"),
					stroke: s.getAttribute("stroke"),
					style: s.getAttribute("style"),
				};
			}, html);
			assert.equal(probe.tag, "svg");
			assert.equal(probe.cls, "icon");
			assert.equal(probe.hidden, "true");
			assert.match(probe.href, spriteHref("chevron-left"));
			for (const k of ["fill", "stroke", "style"] as const)
				assert.ok(
					probe[k] === null || /^(currentColor|none)$/.test(probe[k] ?? ""),
					`no fixed ${k}: ${probe[k]}`,
				);

			await openSession(page);
			await fileInput(page).setInputFiles({
				name: "fox85.png",
				mimeType: "image/png",
				buffer: png(0),
			});
			await thumbs(page).waitFor();
			const remove = pane(page).getByRole("button", {
				name: "Remove this image",
				exact: true,
			});
			assert.equal(await remove.count(), 1, "拿掉這張 by role and name");
			await assertIcon(remove, "x", "", "Remove this image");
			await remove.click();
			await thumbs(page).waitFor({ state: "detached", timeout: 5000 });

			await addTag(page);
			const x = page
				.locator("#fox85")
				.getByRole("button", { name: "Remove Foo", exact: true });
			assert.equal(await x.count(), 1, "移除 Foo by role and name");
			await assertIcon(x, "x", "", "移除 Foo");
		},
	);
});
