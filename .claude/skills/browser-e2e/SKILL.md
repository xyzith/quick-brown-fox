---
name: browser-e2e
description: Install Chromium for the Playwright browser e2e tests on every runner machine (by hand, again after a playwright bump) and run them.
---

# Browser e2e: install and run

What the browser tests are and their fixture: `.claude/rules/tests.md`.

Every runner runs the browser tests alike (FOX-71, FOX-106); nothing skips them. Without Chromium each browser test fails with the install command in its message. Nothing installs it for you (not `npm ci`, worktree setup or deploy).

1. Install Chromium once on each machine, after `npm ci` so `npx` uses the pinned playwright and not the latest. Downloads to `~/.cache/ms-playwright`.
   - An x86 machine (WSL): `cd runner && npx playwright install chromium`.
   - An aarch64 Debian machine: the same `cd runner && npx playwright install chromium` in the checkout its runner works in, then the system libraries Chromium needs: `cd runner && sudo npx playwright install-deps chromium`. That step needs sudo, so the owner runs it by hand; a session never does.
2. After a playwright version bump (the runner dependency is pinned; since FOX-176 the runner itself uses it to shrink the pictures of `ticket blocker --image`), repeat step 1 on every runner machine by hand: the new version wants its own Chromium build and the old one no longer counts.
3. Run: `.fox/test-e2e`, or just these: `cd runner && npx tsx --test --test-concurrency=1 --test-reporter=tap test/e2e-pairing.test.ts`. `runner/test/e2e-browser-env.test.ts` runs `e2e-pairing.test.ts` in a child process to check them: without Chromium every browser test fails with the install command; with Chromium they run and pass, none skipped (it still also sets the old `RUNNER_ROLE`, which a runner now ignores).
