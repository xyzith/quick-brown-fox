# Notes no longer true

Sentences from the old AGENTS.md that stopped being true when FOX-58 moved the docs, kept here so nothing was dropped silently.

- 前端規則, Tests (until FOX-58): `hub/test/agents-md.test.ts` checks this section exists. (FOX-58 deleted that wording-only test.)

Sentences that stopped being true when FOX-113 split the rules (tickets.md into topic rules, web-components.md and web-utils.md into refs):

- AGENTS.md 文件規範 (until FOX-113, when `--moved-from` started to check the `.claude/` docs too): 搬家時加 `--moved-from <commit>`，列出那個 commit 的 AGENTS.md 裡、現在 AGENTS.md 與 `.claude/` 文件都找不到的句子。
- `.claude/rules/web.md` (until FOX-113, when both lists became refs): **Lists (FOX-51).** Every `fox-` element is listed in `.claude/refs/web-components.md`, the shared helpers in `.claude/refs/web-utils.md` (both load for `hub/web/**`).
