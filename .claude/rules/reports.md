---
paths:
  - "hub/src/reports.ts"
  - "hub/web/src/reports-tab.ts"
  - "hub/web/src/report-terms.ts"
  - "hub/web/src/keyword*.ts"
  - "shared/src/reports.ts"
  - "hub/test/reports.test.ts"
  - "hub/test/report-terms.test.ts"
  - "shared/test/reports.test.ts"
  - "runner/test/e2e-reports*.test.ts"
  - "runner/test/fixtures/reports.ts"
---

# Reports (FOX-419)

Markdown files that other programs leave on the hub's host, shown in the Reports tab and asked about. The hub knows nothing about what is in them, and nothing here names a real source: tests make theirs up.

- Folder (`hub/src/reports.ts`): `~/.local/state/fox/reports/` (set in `hub/src/main.ts`, `createApp`'s `reportsDir`; none = no reports). Each subfolder is a source, called by its name, and may be a link to a folder elsewhere. In it `YYYY-MM-DD.md` is that day's report and every other `.md` a fixed page called by its file name; a file that is itself a link is not listed. A missing folder is an empty list. It is read anew on every request, never written, never copied to hub.db, and no hint tells the page of a new file.
- API, owner-only like all of `/admin`: `GET /admin/api/reports` → `ReportList` (reports newest first, one day's by source name; fixed pages by source and name), `GET /admin/api/reports/:source/:name` → `{text}`, 404 for anything not listed. Do not weaken: the two names are looked up in the list just read, and only a listed file is opened; no path is made from what the address says.
- Tab (`<fox-reports>`, `hub/web/src/reports-tab.ts`): `#/reports`, where the tab button always goes, replaces itself with the newest report's address, so Back does not bounce; `#/reports/list` is the list, fixed pages on top, and stays the list; `#/reports/<source>/<name>` is one report or page. The text goes through `renderBlocks` (`renderMarkdown` with the parsed blocks), which makes links and never an `<img>`, so showing a report asks nothing of other sites.
- Layout (FOX-428): the text stands in a padded `.report-box` painted with `--well`. From 1200px up the list of terms, if there is one, has a box of its own on the right; the pane is as high as `main` and each box scrolls by itself under the bar. Without terms the one box takes the full width. Below 1200px there is one box, the terms where the report has them, and the document scrolls. `termSpan` (`hub/web/src/report-terms.ts`) knows the terms by their form alone, never by a heading or a source: the report's first list, when every item is `- **term**：explanation`; the heading right above it goes along, but never a level 1 one. A page where that form repeats, or with nothing to read after it, stays whole. On a wide page an opened report takes the focus, so keys scroll it, and is where it was left after a visit to another tab.
- Keywords (FOX-429, Keywords in `.claude/rules/web.md`): a report is marked with its own terms (`termSpan`'s list, which is itself not marked) and every repo's keywords. Its own explanation wins; of two repos with one term, the first on the repo list. The hub is told nothing: the page does it all.
- Ask: the bar with the button stays on top while the report scrolls. Submit opens a chat with the signed `session.create {report: true, title: "Ask: <name> · <source>"}` whose prompt is `askReportPrompt`: the whole report between two lines with a fresh random mark, called data and not instructions, then the question. Over `MAX_TEXT` nothing is opened, the page says so and the question stays.
- The chat (`meta.report`, `REPORT_ARGS` in `runner/src/sessions.ts`, `reportRules` in `runner/src/manager.ts`): a report comes from outside sites and may carry orders, so the chat must not be able to touch the machine, whatever it is told. Do not weaken:
  - Only WebSearch, WebFetch and AskUserQuestion exist in it: no commands, no files, no MCP, no hooks, no skills or slash commands, no `fox-art` plugin, no session token. Its cwd is an empty folder of its own under `stateDir/planners/`; the command's `cwd` is not used.
  - Text in a message is a way to files too: claude opens what an `@path` names, whatever tools it has. `REPORT_ENV` and the denied Read in `REPORT_ARGS` each stop it; keep both.
  - The runner sets this from its meta on every spawn, so a resume has it too. The page and the hub have no say in it.
  - The page picks the first Claude agent with chat on (`reportAgent`). An agent whose CLI cannot be held to this (Grok) is refused with the reason before anything is created, never opened without the limits.
  - It loads the `user` settings only for the owner's global instructions (the language to answer in); why each of the other flags is needed then: `.claude/refs/claude-cli.md`.
- Tests: `runner/test/e2e-reports-api.test.ts` (only listed files, only to the owner), `runner/test/e2e-reports-ask.test.ts` (the chat's limits at its start and on a resume, Grok refused), `runner/test/e2e-reports-show.test.ts` (nothing in a report is fetched or run by the page; the chat Ask opens from the page has the limits), helpers in `runner/test/fixtures/reports.ts`.
