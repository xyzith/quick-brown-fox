# Quick Brown Fox

Web hub for its owner. The hub runs on a small always-on host as the systemd user unit `fox.service` on `127.0.0.1:3010`, reached only through a Cloudflare tunnel with Access in front. Development and the runners are on other machines or on that host too. 機器相關細節見 `~/AGENTS.md`（hosts, users, paths, the domain, Cloudflare setup, deploy targets）: they are not in this repo.

Keep personal data out of the repo: no user names, home paths, host names, domains, Access team names, emails or private repo names in code, tests, docs or commit messages. Tests use made-up values (`/srv/…`, `example-team`, `other-repo`). The only exception: the public URL of `piying`, account name included, may stand in `package.json`, `package-lock.json`, the document that says how to update it (`.claude/rules/web.md`) and the art skills (`runner/prompts/art/skills/`), which link to the document of its tool. The real values live outside git:

- Repo list (name, path, Git URL, deploy script): in the hub (hub.db), managed by the owner in the web page's Repos tab. To add a repo: Repos tab → Add repo, from a browser paired with the runners, whose save signs it; no file to edit and nothing to restart, the hub pushes the list to every runner. What the repo itself needs: `runner/prompts/ticket/onboarding.md`; how the list works: `.claude/rules/protocol.md`.
- Deploy host: `DEPLOY_HOST`, set in Quick Brown Fox's deploy script in the Repos tab (or in the optional `~/.config/fox/deploy.env`): `.claude/skills/deploy/SKILL.md`.
- Other machine values: env or config files outside git, such as the hub's `~/.config/fox.env`.

## Layout

npm workspaces monorepo. Keep the split from day one; do not fold runner code into hub.

| Dir | Package | Runs on | What |
|---|---|---|---|
| `hub/` | `@fox/hub` | one always-on host | The only public entry: Access JWT auth, session list, UI. Relays runner traffic; never executes commands itself. |
| `runner/` | `@fox/runner` | any number of machines | Dials the hub, runs `claude` sessions. Executes only commands signed by a paired browser. |
| `shared/` | `@fox/shared` | both | Protocol types and signing code. Imported as TS source (`exports` → `src/index.ts`). |

Plan, status and reference designs: see `~/AGENTS.md`.

## Stack

Node 22.23.4 (`nvm exec 22.23.4 …`) + TypeScript, Hono on `@hono/node-server`, run by `tsx` (no build step on the server). The runner spawns the `claude` CLI directly (`-p --input-format stream-json --output-format stream-json`), not the SDK: sessions must survive runner restarts (stdout to file, own process group), which the SDK cannot do. Front end: native custom elements (Light DOM, shadow DOM for generic widgets; no framework, no bundler) compiled by `tsc`; see 前端規則. No Express, no nginx: TLS and caching are Cloudflare's job.

前端規則: `.claude/rules/web.md`. Front-end knowledge (FOX-83): the project settings enable the upstream plugin `modern-web-guidance` (GoogleChrome/modern-web-guidance; installed once per runner repo); when and how to use it, and why Quick Brown Fox's rules win over its examples, is the section 「前端指南：modern-web-guidance」 in `.claude/rules/web.md`.

Before adding anything that names a person, a machine or a place, read the rule at the top of this file.

## Coding 規則：只支援最新環境

- 目標環境只有兩個：最新版 Chrome（Chromium）與 repo 指定的 Node 版本（Node 22，見 AGENTS.md 的 Stack）。
- Safari、Firefox 與任何舊版瀏覽器都不考慮、不支援。
- 前端（`hub/web`）：Chrome 最新穩定版支援的 JS / TS / CSS 語法與 API 直接用。
- hub / runner / shared：Node 22 支援的語法與 API 直接用；型別以 ES2024 lib 為準（Node 22 已有、但屬 ES2025 的 API，如 Set 的 union、Iterator helpers，型別檢查還不放行）。
- 不寫 polyfill、降級語法、vendor prefix fallback 或 feature detection。
- tsconfig 對齊上面兩個環境：`hub/tsconfig.web.json` 的 target / lib 是 ESNext，`tsconfig.base.json`（Node 端）是 ES2024（兩邊都另帶 DOM 型別）。這只擋 ECMAScript 內建物件：Node 端 ES2025 起的內建 API 過不了型別檢查，但 `@types/node` 與 DOM 型別比 Node 22 新，前端的 ESNext 型別也可能比 Chrome 穩定版寬；型別檢查過了不代表執行環境一定有，用到新 API 前先確認 Node 22 / Chrome 穩定版真的支援。

## Coding 規則：不過度設計

這是個人／家用專案，不是公司專案：程式維持簡單，設計和實作只做 ticket 要的東西。

- 罕見、偶發的邊際情況不寫特別處理，直接丟錯（錯誤訊息要看得出是哪裡、什麼出錯）；真的常發生，owner 會開單處理。
- 不為過渡期寫相容層：功能做到一半、新舊格式並存、分段上線的中間狀態都不必支援，owner 會等整個功能做完才用。
- 不預先抽象，不留沒人用的擴充點或設定。
- 拿不定某個情況要不要處理時，預設不處理，在 review summary 或 ticket followup 記一筆。

例外（不因此放寬）：

- 可能遺失或弄壞資料（hub.db、repo 內容、設定檔）的情況照樣要處理；只有「丟錯就結束、不傷資料」的才放著不管。
- 一次性 migration 照 `.claude/rules/migrations.md` 的要求，在全新安裝與不適用的機器上也要安全（migration 跑錯會傷資料）。
- Auth、安全與個資規則（「Auth (do not weaken)」與開頭的個資規則）照舊。

## Auth (do not weaken)

- The server listens on loopback only. Never bind `0.0.0.0`; never add a route without an Access app in front.
- The rest (Access JWT checks, the two Access apps, login renewal, runner tokens and approval): `.claude/rules/auth.md`.

## Working here

- Write tests first for auth, routing, and signing. Hub tests sign their own JWTs (`hub/test/access.test.ts`) and call `app.request()`; no network.
- Before a commit, all pass from the repo root: `npm test`, `npm run typecheck`, `npx biome check`. `.fox/test-unit` runs the last two itself before the tests and stops when either fails (FOX-207).
- No import cycles (FOX-207): biome's `noImportCycles` is an error (type-only imports do not count). Move what both files need into a module neither imports back, such as `shared/src/runner-id.ts`.
- For anything bigger than a small fix, tell me the plan in a few lines in chat first. No plan files.
- UI text is English (FOX-88, FOX-89): the page's own text and every message hub, shared and runner send to it (API errors, WebSocket reasons, ticket events and blockers); logs and stored data are exempt. Details: `.claude/rules/web.md` 「UI 文字：英文」.
- Prompts are English too (FOX-169), so the tool needs no i18n if it is ever used by others: write every new prompt to claude (system prompts, role templates in `runner/prompts/`, messages the runner or hub sends a session) in English, fixed ticket terms included (FOX-193: Accept, Send back, Unblock, prerequisite, Open questions; the terms of `.claude/rules/web.md`). `hub/test/server-english.e2e.ts` fails on any CJK text in the string literals of `hub/src`, `shared/src` and `runner/src` or in the `.md` files of `runner/prompts/`; there is no exemption list. Which language a session talks to the owner in is the owner's own global setting (each runner machine's `~/.claude/CLAUDE.md`), never the repo's: no prompt names a language for the owner (`LANGUAGE_RULE` in `runner/src/manager.ts` says to use the one the global instructions name, else the user's). How agents think and work in is up to them (English is cheaper, not required).
- Ticket ids (FOX-62): Docs and comments write `FOX-42` where they used to write the word ticket or 工單 followed by `#42` (`hub/test/ticket-refs-repo.e2e.ts` scans the repo for that); short back-references like `(#41)` stay as they were (FOX-62 decision D1).
- E2E tests (FOX-67): a test names the ticket criterion it proves as `[FOX-N ACn]` (several: `[FOX-58 AC1] [FOX-58 AC2]`); `ticket test e2e` counts only the running ticket's tags, so never change another ticket's. A ticket's new e2e tests go in new files; never add them to an existing test file: a `runner/test/e2e-main/<topic>.ts` module when they need the shared hub, runner and device, else their own `runner/test/e2e-<topic>.test.ts`; shared test helpers go in `runner/test/fixtures/`. Changing what an existing test expects, because the ticket changes that behavior, is done in place. Which new e2e tests stay (FOX-285): every criterion is first proven by an e2e; then, once everything passed and before handing in, a feature or bug ticket deletes its own new e2e tests by default and keeps only those with a reason. The reasons, and the layout: `.claude/rules/tests.md`.
- Deploy: `.claude/skills/deploy/SKILL.md`.
- Pushing is the runner's (a hand-in's branch, the base after 驗收; see Canonical copy). By hand, push only `main` to `fox-sync`, only to deploy, and only once the owner says so; never force, never another remote. Canonical copy: `.claude/rules/tickets.md`.

## 文件規範

給 AI 讀的文件與 AI 用的工具只放在下面這些地方。之後新增知識時，依這個順序判斷放哪裡，預設不放 AGENTS.md。

- 根目錄 `AGENTS.md`：唯一放在 `.claude/` 外的 AI 文件（Claude Code 只從根目錄讀它），每個 session 都整份載入。只放每個 session 都必須知道的：專案概要、全域規則、各類文件的索引。
- `.claude/skills/<名稱>/SKILL.md`：完整、可照著做的流程。平時只載入 frontmatter 的 `description`，所以要有 `name` 與 `description`，`description` 最多 200 字元；內文和附檔在用到時才讀。只有這個 skill 用的 script 放在這個 skill 的資料夾裡。
- `.claude/rules/<主題>.md`：跟 repo 某一區塊有關的規則，必須有 `paths:` frontmatter，只在動到那些檔案時載入。
- `.claude/refs/<主題>.md`：很少用到的參考資料（設計來由、歷史決定、CLI 行為觀察等），預設不載入；由 AGENTS.md 或某個 rule／skill 用路徑指過去，需要時才讀。
- `.claude/scripts/<類別>/<工具>/`：多處共用（測試、手動、多個 skill）的 AI 用工具 script，一個類別一個資料夾，工具和它的設定檔放在同一個資料夾。新工具放不進現有類別時才開新類別，並更新下面的類別清單。類別：
  - `check/`：檢查 repo、違規時 exit 1 的工具（`doc-check/`）。
  - `analyze/`：讀本機資料、印出統計的分析工具，不上傳任何東西（`transcript-usage/`：claude transcript 的 tool_result 字元數與每輪 usage，FOX-114）。
  - `cloud/`：Claude 雲端 session 執行的 script 與它的 prompt（`daily-test/`：每日測試與工單 e2e，FOX-278、FOX-322）。
- `runner/prompts/<角色>/…md`（FOX-116）：runner 給 session 的角色 prompt 範本，runner 填入工單的值後交給 session（工單 session：`runner/src/ticket-prompt.ts`，寫成 `--plugin-dir` 的 plugin，各階段一個 skill，外加接入規範 `runner/prompts/ticket/onboarding.md`）。不是給在這個 repo 工作的 session 讀的；工單也會在其他 repo 跑，所以不放 `.claude/`。範本和 prompt 只寫對任何 repo 都成立的規則，裡面的 Quick Brown Fox 指工單系統；只屬於本 repo 的規則寫在這裡或 `.claude/`（FOX-133）。
- `runner/prompts/art/`（FOX-327）：美術的通用做法，一個 Claude Code plugin（`fox-art`，兩個 skill：`technique`、`animation`），runner 原封不動交給它開的每個 Claude session，任何 repo 都讀得到。只寫一般的做法，不寫任何角色的零件、檔案或指令；做過有效、做過失敗、沒試過要分清楚。不是 runner 開的 session 直接讀 `runner/prompts/art/skills/<名稱>/SKILL.md`。
- `art/`（FOX-289）：美術設定。畫風在 `art/style.md`，每個角色在 `art/characters/<角色>/`（文字設定 `setting.md`、參考圖 `reference.webp`）；畫任何圖之前先讀。做圖和做動畫的通用做法不在這裡，在 skill `fox-art:technique`（選做法、寫產圖 prompt）和 `fox-art:animation`（逐格動畫），見上一條；這裡只寫 Brom Fox 自己的零件、數字、檔案和輸出指令：走路、跑步等拆件骨架在 `art/sprite-animation.md`（FOX-294），呼吸、打字等網格變形在 `art/mesh-warp.md`（FOX-310），頁面播放器讀的動作資料（零件圖加數字）的格式和輸出在 `art/motion.md`（FOX-341）。做動畫之前 skill 和這三份都先讀。
  - `art/gallery.json`（FOX-354）：Repos 分頁上這個 repo 的頁面要顯示哪些圖、動畫和 `lore/` 以外的文件；格式在 `runner/prompts/ticket/onboarding.md`。美術定案（新增、搬移、刪除、改每格時間）的同一次改動要更新它。
- `lore/`（FOX-304）：背景知識，寫角色台詞或介面文案、畫角色、替東西命名之前先讀相關的那份，其他工作不用讀。`lore/characters/<角色>.md` 寫角色是誰（身分、來歷、個性、說話方式、和其他角色的關係），`lore/world.md` 寫世界觀，`lore/glossary.md` 寫名詞解釋（每個名詞一兩句，寫明正式寫法）；需要哪個檔才開哪個檔，不先放空檔。角色長什麼樣、怎麼畫寫在 `art/`，同一件事只寫一邊，兩邊的檔案開頭互相指路。內容由 AI 依 owner 說的話修改；沒寫到的設定不自己編，要用到時先問 owner。
- 根目錄 `README.md`（英文，FOX-281）與 `README.zh-TW.md`（它的完整繁體中文翻譯，章節與順序相同，FOX-287）：給人看的，介紹、從零安裝、安全模型；安裝步驟、部署設定或 env 有變時兩份一起更新。改其中一份時，同一次改動要更新另一份；沒有自動檢查會抓到漏改。指令、路徑、環境變數、程式碼區塊和介面上的按鈕名稱兩份一字不差，不翻。授權是根目錄 `LICENSE`（MIT）。
- repo 裡不放其他給 AI 讀的 `.md`（不另開 `docs/`、計畫檔、`CLAUDE.md` 副本等）。機器、主機、路徑相關的寫在 repo 外的 `~/AGENTS.md`（見開頭的個資規則）。
- 文件裡的「see X」指的是某個 rule 裡以 X 開頭的條目或某一節（原本都在 AGENTS.md 裡）；用 `grep -rn 'X' .claude/rules` 找。
- 改完文件跑 `node .claude/scripts/check/doc-check/check.mjs`（`npm test` 第一步也跑它）：位置、rule 的 `paths:`、skill 的 `name`／`description`、ref 有人指、文件提到的 `.claude/` 路徑存在。搬家時加 `--moved-from <commit>`，列出那個 commit 的 AGENTS.md 與 `.claude/` 文件裡（FOX-113 起不只 AGENTS.md）、現在 AGENTS.md 與 `.claude/` 文件都找不到的句子。不為文件字句寫測試。

## 索引

Rules（動到 `paths:` 裡的檔案時自動載入）：

- `.claude/rules/auth.md`：Access JWT、兩個 Access app、登入續期、runner 的 Access 與核准。
- `.claude/rules/protocol.md`：簽章 envelope、runner 身分與配對、relay、repo 名單。
- `.claude/rules/runner.md`：runner、worktree、manager、quota、auto-resume、全部關閉、`serve` 服務。
- `.claude/rules/tickets.md`：planner、工單、runner 順序、開工授權、scheduler、驗收、merge check、fox-sync。
  - 它只是索引（FOX-113），內容按主題拆在 `.claude/rules/tickets-planner.md`、`.claude/rules/tickets-flow.md`、`.claude/rules/tickets-scheduler.md`、`.claude/rules/tickets-accept.md`、`.claude/rules/tickets-daily.md`。
- `.claude/rules/concepts.md`：Concepts 分頁（還沒要開工的概念）：儲存、API、討論 session 的限制。
- `.claude/rules/reports.md`：Reports 分頁（外面的程式放在 hub 主機上的日報）：資料夾、API、Ask 對話的限制。
- `.claude/rules/web.md`：前端規則、modern-web-guidance 指南的用法、hash 路由、Web UI 元件。
- `.claude/rules/web-chat.md`：對話框與 slash command、中斷／撤回、session 列表、markdown、diff、圖片、未讀、狀態列。
- `.claude/rules/tests.md`：e2e 測試的組成與瀏覽器測試 fixture。
- `.claude/rules/backup.md`：hub.db 備份。
- `.claude/rules/migrations.md`：一次性 migration 怎麼寫（hub 與 runner 開機時各跑一次的 repo 外資料／設定變更、髒資料清理）。

Skills：

- `.claude/skills/deploy/SKILL.md`：部署 hub。
- `.claude/skills/browser-e2e/SKILL.md`：安裝 Chromium、跑瀏覽器 e2e。

新 repo 接上 Quick Brown Fox（工單系統）：

- `runner/prompts/ticket/onboarding.md`：接入規範，owner 與任何 repo 的工單 session（skill `fox-ticket:onboarding`）都讀這一份：要 commit 的 `.fox/test-unit`、`.fox/test-e2e`、可選的 `.fox/worktree-setup` 與 `.fox/accept-check`，背景知識的位置 `lore/`，以及 owner 在 Repos 分頁填的設定與 deploy script。

美術（畫圖、做動畫或規劃美術工單前讀）：

- `runner/prompts/art/skills/technique/SKILL.md`（skill `fox-art:technique`）：選做法、寫產圖 prompt。
- `runner/prompts/art/skills/animation/SKILL.md`（skill `fox-art:animation`）：逐格動畫的通用做法。
- `art/sprite-animation.md`、`art/mesh-warp.md`：Brom Fox 的零件、程式、數字和輸出指令。
- `art/motion.md`：動作資料（零件圖加數字的 JSON）的格式、上限、節奏，和看板娘動作的輸出指令。

Refs（需要時才讀）：

- `.claude/refs/access-zero-trust.md`：登入續期需要的 Zero Trust 設定。
- `.claude/refs/quota-calibration.md`：`fox-runner quota report`。
- `.claude/refs/claude-cli.md`：觀察到的 claude CLI 行為。
- `.claude/refs/grok-cli.md`：觀察到的 Grok CLI 行為。
- `.claude/refs/history.md`：搬家時已不再成立的句子。
- `.claude/refs/web-components.md`、`.claude/refs/web-utils.md`：前端 element 與共用函式列表。

Scripts：`.claude/scripts/check/doc-check/check.mjs`（文件規範）、`.claude/scripts/analyze/transcript-usage/transcript-usage.mjs`（transcript 的 context 去向，用法寫在檔頭）、`.claude/scripts/cloud/daily-test/run.sh`（雲端跑每日測試與工單 e2e，見 `.claude/rules/tickets-daily.md`）。
