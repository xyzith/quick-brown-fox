# Access login renewal: Zero Trust settings

From AGENTS.md's Auth section (FOX-53; the renewal itself is in `.claude/rules/auth.md`).

Zero Trust settings this needs (owner, by hand, 2026-12-01): global session 1 month (Zero Trust > Access controls > Access settings > Set your global session duration); it must be longer than the app session, else there is no global session left to re-issue from and every renewal needs Google, which cannot load in an iframe.

Admin app Session Duration 24 hours (Zero Trust > Access controls > Applications > the app > Edit; a Session Duration set on a policy overrides the app's; the admin app has one owner-only policy with none).
