/**
 * FOX-138: the Concepts tab in headless Chromium (create, read, edit, two
 * editors, delete) and its API's access checks. Each browser test its own
 * hub with one runner the page is paired with (`fixtures/repo-world.ts`).
 * Every assumed name is in `fixtures/concepts.ts`. The discussion and
 * planning sessions: `e2e-concepts-sessions.test.ts`.
 */
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dateTimeText } from "@fox/shared";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { Page } from "playwright";
import {
	accessKeyPair,
	jwt,
	OWNER,
	ownerHeaders,
	TEAM,
} from "./fixtures/access.ts";
import { closeBrowser } from "./fixtures/browser.ts";
import {
	CONCEPT_STALE,
	CONCEPT_STEP,
	CONCEPTS_API,
	conceptAdd,
	conceptApi,
	conceptBody,
	conceptGet,
	conceptList,
	conceptPress,
	conceptRow,
	conceptRows,
	conceptShown,
	conceptShows,
	conceptsTab,
	conceptTextBox,
	conceptTitleBox,
	conceptToast,
	openConcept,
	openConcepts,
} from "./fixtures/concepts.ts";
import { startHub } from "./fixtures/hub.ts";
import {
	repoPage,
	repoRunner,
	repoSetup,
	repoTeardown,
	repoWorld,
} from "./fixtures/repo-world.ts";
import { button } from "./fixtures/tickets-ui.ts";
import { sleep, waitFor } from "./fixtures/util.ts";

before(async () => {
	await repoSetup("fox-e2e-concepts-", { web: true });
});
afterEach(repoTeardown);
after(async () => {
	await closeBrowser();
});

async function conceptWorld() {
	const w = await repoWorld();
	await repoRunner(w);
	return { w, http: w.http, page: await repoPage(w) };
}

/** Types the form's title and text. */
async function fillForm(page: Page, title: string, text: string) {
	await conceptTitleBox(page).fill(title, { timeout: CONCEPT_STEP });
	await conceptTextBox(page).fill(text, { timeout: CONCEPT_STEP });
}

describe("the Concepts tab (FOX-138)", () => {
	test("New concept asks for no repo; a stored concept's title and update time are in the list, after a reload too [FOX-138 AC1]", async () => {
		const { http, page } = await conceptWorld();
		await openConcepts(page);
		assert.equal(await conceptRows(page).count(), 0);
		await conceptPress(page, "New concept");
		assert.equal(
			await conceptsTab(page)
				.getByLabel("Repo")
				.filter({ visible: true })
				.count(),
			0,
			"no repo to pick",
		);
		const saved = await conceptAdd(
			http,
			"Garden planner",
			"# Why\n\nBeds are a mess.\n",
		);
		assert.equal(saved.title, "Garden planner");
		assert.equal(
			(await conceptGet(http, saved.id)).text.trim(),
			"# Why\n\nBeds are a mess.",
		);
		const listed = async () => {
			await openConcepts(page);
			await conceptRow(page, "Garden planner").waitFor({
				timeout: CONCEPT_STEP,
			});
			assert.equal(await conceptRows(page).count(), 1);
			const text = (await conceptRows(page).textContent()) ?? "";
			assert.ok(text.includes(dateTimeText(saved.updatedAt)), text);
		};
		await page.goto("/admin#/concepts");
		await listed();
		await page.reload();
		await listed();
	});

	test("a concept opened from the list or straight by its URL is rendered markdown: heading, list, a real table [FOX-138 AC2]", async () => {
		const { http, page } = await conceptWorld();
		const c = await conceptAdd(
			http,
			"Render me",
			"## Big picture\n\n- first point\n- second point\n\n| Part | Cost |\n|---|---|\n| Pump | 12 |\n| Hose | 7 |\n",
		);
		const rendered = async () => {
			await conceptShown(page, "Render me");
			const body = conceptBody(page);
			await body
				.getByRole("heading", { name: "Big picture", exact: true })
				.waitFor({ timeout: CONCEPT_STEP });
			assert.deepEqual(await body.locator("li").allInnerTexts(), [
				"first point",
				"second point",
			]);
			assert.deepEqual(await body.locator("table th").allInnerTexts(), [
				"Part",
				"Cost",
			]);
			assert.deepEqual(await body.locator("table td").allInnerTexts(), [
				"Pump",
				"12",
				"Hose",
				"7",
			]);
			assert.doesNotMatch((await body.textContent()) ?? "", /\|---|##/);
		};
		await openConcepts(page);
		await conceptRow(page, "Render me").click({ timeout: CONCEPT_STEP });
		await page.waitForURL(new RegExp(`#/concepts/${c.id}$`), {
			timeout: CONCEPT_STEP,
		});
		await rendered();
		// A fresh page load, straight on the concept's URL.
		const direct = await page.context().newPage();
		await direct.goto(`/admin#/concepts/${c.id}`);
		await conceptShown(direct, "Render me");
		await page.close();
		await conceptBody(direct)
			.getByRole("cell", { name: "Hose", exact: true })
			.waitFor({ timeout: CONCEPT_STEP });
	});

	test("Edit and Save: detail and list show the new title and text, and the list puts the newest update first [FOX-138 AC3]", async () => {
		const { http, page } = await conceptWorld();
		const a = await conceptAdd(http, "Alpha", "alpha old text");
		await sleep(20);
		await conceptAdd(http, "Beta", "beta text");
		await openConcepts(page);
		const titles = async (first: string, second: string) =>
			waitFor(
				async () => {
					const t = await conceptRows(page).allTextContents();
					return (
						t.length === 2 && t[0].includes(first) && t[1].includes(second)
					);
				},
				`the list is ${first}, ${second}`,
				CONCEPT_STEP,
			);
		await titles("Beta", "Alpha");
		await openConcept(page, a);
		await conceptPress(page, "Edit");
		await waitFor(
			async () =>
				(await conceptTextBox(page).inputValue()).trim() === "alpha old text",
			"the form holds the stored text",
			CONCEPT_STEP,
		);
		assert.equal(await conceptTitleBox(page).inputValue(), "Alpha");
		await sleep(20);
		await fillForm(page, "Gamma", "alpha new text");
		await conceptPress(page, "Save");
		await conceptShown(page, "Gamma");
		await conceptShows(conceptBody(page), "alpha new text");
		assert.doesNotMatch(
			(await conceptBody(page).textContent()) ?? "",
			/old text/,
		);
		await page.goto("/admin#/concepts");
		await titles("Gamma", "Beta");
	});

	test("saving over a change made in another page is refused as already updated: the other's text stays stored, what was typed stays in the boxes [FOX-138 AC4]", async () => {
		const { http, page } = await conceptWorld();
		const c = await conceptAdd(http, "Shared", "version one");
		const other = await page.context().newPage();
		for (const p of [page, other]) {
			await openConcept(p, c);
			await conceptPress(p, "Edit");
			await conceptTextBox(p).waitFor({ timeout: CONCEPT_STEP });
		}
		await fillForm(page, "Shared mine", "my long typing");
		await fillForm(other, "Shared theirs", "their version");
		await conceptPress(other, "Save");
		await conceptShown(other, "Shared theirs");
		// The change's hint reaches this page too; it must not turn the open
		// form into an edit of the new version.
		await sleep(400);
		await conceptPress(page, "Save");
		await conceptToast(page)
			.filter({ hasText: CONCEPT_STALE, visible: true })
			.waitFor({ timeout: CONCEPT_STEP });
		assert.equal(await conceptTitleBox(page).inputValue(), "Shared mine");
		assert.equal(await conceptTextBox(page).inputValue(), "my long typing");
		const now = await conceptGet(http, c.id);
		assert.equal(now.title, "Shared theirs");
		assert.equal(now.text.trim(), "their version");
	});

	test("a save refused over a version this page never heard of shows that version; Cancel and Edit then start from it [FOX-138 AC4]", async () => {
		const { http, page } = await conceptWorld();
		const c = await conceptAdd(http, "Missed", "version one");
		await openConcept(page, c);
		await conceptPress(page, "Edit");
		await fillForm(page, "Missed mine", "my typing");
		// The page cannot read the change its hint is about, as when the
		// socket was down.
		const url = `**${CONCEPTS_API}/${c.id}`;
		const asked = page.waitForRequest(url);
		await page.route(url, (r) => r.abort());
		const { rev } = await conceptGet(http, c.id);
		const put = await conceptApi(http, "PUT", `/${c.id}`, {
			title: "Missed",
			text: "version two",
			rev,
		});
		assert.equal(put.status, 200);
		await asked;
		await page.unroute(url);
		await conceptPress(page, "Save");
		await conceptShows(conceptBody(page), "version two");
		assert.equal(await conceptTextBox(page).inputValue(), "my typing");
		await conceptPress(page, "Cancel");
		await conceptPress(page, "Edit");
		assert.equal(await conceptTextBox(page).inputValue(), "version two");
		await fillForm(page, "Missed", "version three");
		await conceptPress(page, "Save");
		await conceptShows(conceptBody(page), "version three");
	});

	test("an edit left for another concept is there again on the way back (FOX-138)", async () => {
		const { http, page } = await conceptWorld();
		const a = await conceptAdd(http, "First", "text a");
		const b = await conceptAdd(http, "Second", "text b");
		await openConcept(page, a);
		await conceptPress(page, "Edit");
		await fillForm(page, "First typed", "typed and not saved");
		await openConcept(page, b);
		await conceptShows(conceptBody(page), "text b");
		await conceptPress(page, "Edit");
		assert.equal(await conceptTextBox(page).inputValue(), "text b");
		await conceptPress(page, "Cancel");
		await openConcepts(page);
		await conceptRow(page, "First").click({ timeout: CONCEPT_STEP });
		await conceptTextBox(page).waitFor({ timeout: CONCEPT_STEP });
		assert.equal(await conceptTitleBox(page).inputValue(), "First typed");
		assert.equal(
			await conceptTextBox(page).inputValue(),
			"typed and not saved",
		);
	});

	test("Delete asks again: Cancel changes nothing; Confirm delete takes it off the list, after a reload too [FOX-138 AC5]", async () => {
		const { http, page } = await conceptWorld();
		const gone = await conceptAdd(http, "Short lived", "bye");
		const kept = await conceptAdd(http, "Long lived", "stay");
		const asStored = await conceptGet(http, gone.id);
		await openConcept(page, gone);
		await conceptPress(page, "Delete");
		await button(conceptsTab(page), "Confirm delete").waitFor({
			timeout: CONCEPT_STEP,
		});
		assert.deepEqual(await conceptGet(http, gone.id), asStored, "one press");
		await conceptPress(page, "Cancel");
		await button(conceptsTab(page), "Delete").waitFor({
			timeout: CONCEPT_STEP,
		});
		assert.deepEqual(await conceptGet(http, gone.id), asStored, "cancelled");
		await conceptPress(page, "Delete");
		await conceptPress(page, "Confirm delete");
		const onlyKept = async () => {
			await openConcepts(page);
			await conceptRow(page, "Long lived").waitFor({ timeout: CONCEPT_STEP });
			await conceptRow(page, "Short lived").waitFor({
				state: "detached",
				timeout: CONCEPT_STEP,
			});
		};
		await waitFor(
			async () => (await conceptList(http)).length === 1,
			"deleted",
			CONCEPT_STEP,
		);
		await page.goto("/admin#/concepts");
		await onlyKept();
		await page.reload();
		await onlyKept();
		assert.deepEqual(
			(await conceptList(http)).map((c) => c.id),
			[kept.id],
		);
		assert.equal((await conceptApi(http, "GET", `/${gone.id}`)).status, 404);
	});
});

describe("concepts in the real hub process (FOX-138)", () => {
	const root = fileURLToPath(new URL("../../", import.meta.url));
	const mainTs = pathToFileURL(join(root, "hub/src/main.ts")).href;
	let dir: string;
	let hub: ChildProcess | undefined;

	before(async () => {
		dir = await mkdtemp(join(tmpdir(), "fox-concepts-hub-"));
		await mkdir(join(dir, "state"));
		const jwk = {
			...(await exportJWK((await accessKeyPair()).publicKey)),
			alg: "RS256",
			use: "sig",
		};
		// The hub fetches Access's public keys: answer with the fake login's.
		await writeFile(
			join(dir, "hub.mjs"),
			`globalThis.fetch = async () => Response.json(${JSON.stringify({ keys: [jwk] })});
const { startHub } = await import(${JSON.stringify(mainTs)});
await startHub([]);
`,
		);
	});
	const stop = async () => {
		const p = hub;
		hub = undefined;
		if (!p || p.exitCode !== null) return;
		const closed = new Promise((r) => p.once("close", r));
		p.kill("SIGKILL");
		await closed;
	};
	after(async () => {
		await stop();
		await rm(dir, { recursive: true, force: true });
	});

	/** Starts the hub on the same hub.db; its address. */
	async function start() {
		const { FOX_REPOS: _, ...env } = process.env;
		const p = spawn(
			process.execPath,
			["--import", "tsx", join(dir, "hub.mjs")],
			{
				cwd: join(root, "hub"),
				env: {
					...env,
					HOME: dir,
					FOX_DB: join(dir, "state", "hub.db"),
					OWNER_EMAILS: OWNER,
					ACCESS_TEAM_DOMAIN: TEAM,
					ACCESS_AUD_HUB: "aud-hub",
					ACCESS_AUD_ADMIN: "aud-admin",
					HOST: "127.0.0.1",
					PORT: "0",
				},
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		hub = p;
		let out = "";
		for (const s of [p.stdout, p.stderr])
			s.on("data", (d) => {
				out += d;
			});
		return waitFor(() => {
			if (p.exitCode !== null) throw new Error(`hub exited:\n${out}`);
			return /listening on (http:\/\/[\d.]+:\d+)/.exec(out)?.[1];
		}, "the hub listens");
	}

	test("a concept is in hub.db: still there, unchanged, after the hub restarts [FOX-138 AC1]", async () => {
		const http = await start();
		const c = await conceptAdd(http, "Kept over restarts", "some text");
		const stored = await conceptGet(http, c.id);
		await stop();
		const again = await start();
		assert.deepEqual(await conceptGet(again, c.id), stored);
		assert.equal((await conceptList(again)).length, 1);
	});
});

describe("concepts API access (FOX-138)", () => {
	const bearer = (token: string) => ({ "Cf-Access-Jwt-Assertion": token });
	/** The owner's claims signed with a key that is not Access's. */
	const forged = async () =>
		new SignJWT({ email: OWNER })
			.setProtectedHeader({ alg: "RS256" })
			.setIssuer(TEAM)
			.setAudience("aud-admin")
			.setIssuedAt()
			.setExpirationTime("1h")
			.sign((await generateKeyPair("RS256")).privateKey);

	const CALLERS: [string, () => Promise<Record<string, string>>][] = [
		["no credentials", async () => ({})],
		["a made-up token", async () => bearer("not.a.jwt")],
		["a token signed by another key", async () => bearer(await forged())],
		["an expired owner token", async () => ownerHeaders(-3600)],
		[
			"an owner token of the other Access app",
			async () => bearer(await jwt({ email: OWNER }, "aud-hub")),
		],
		[
			"somebody not listed",
			async () => bearer(await jwt({ email: "else@example.com" }, "aud-admin")),
		],
		[
			"a runner's token",
			async () =>
				bearer(await jwt({ common_name: "runner.access" }, "aud-runner")),
		],
	];

	for (const [who, headers] of CALLERS)
		test(`list, read, create, update and delete as ${who}: refused, nothing of a concept in the answer, nothing changed [FOX-138 AC10]`, async (t) => {
			const hub = await startHub({
				config: {
					issuer: TEAM,
					aud: { hub: "aud-hub", admin: "aud-admin" },
					owners: [OWNER],
					runner: { aud: "aud-runner" },
				},
			});
			t.after(() => {
				hub.made.close();
				hub.server.close();
			});
			const { http } = hub;
			// The owner can: so a refusal below is about who asks.
			const { id } = await conceptAdd(http, "private-title", "private-text");
			const stored = await conceptGet(http, id);
			const change = { title: "evil", text: "evil", rev: stored.rev };
			for (const [method, path, body] of [
				["GET", "", undefined],
				["GET", `/${id}`, undefined],
				["POST", "", { title: "evil", text: "evil" }],
				["PUT", `/${id}`, change],
				["DELETE", `/${id}`, undefined],
			] as const) {
				const res = await conceptApi(http, method, path, body, await headers());
				const what = `${method} ${CONCEPTS_API}${path}`;
				assert.ok([401, 403].includes(res.status), `${what}: ${res.status}`);
				assert.doesNotMatch(await res.text(), /private-/, what);
			}
			assert.deepEqual(await conceptGet(http, id), stored);
			assert.equal((await conceptList(http)).length, 1);
		});
});
