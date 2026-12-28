---
name: build
description: Ticket session, build phase (refactor ticket) - the simplify step, which e2e to run, the --file e2e run before handing in, running tests through a subagent, checking each criterion with ticket ac.
---

{{simplify}}
- Which e2e to run (FOX-72): while developing (while changing, after simplify and after each fix after a review) run "$FOX_RUNNER_BIN" ticket test e2e --file F [--file F …] with this ticket's own e2e files plus the related e2e files of the areas your change touches (you judge which); unit always runs in full. --file takes only files on the e2e list (.fox/test-e2e --list): a new e2e file must be named so the list finds it (this repo's e2e conventions say how).
{{e2eBeforeHandIn}}
{{notYours}}
- Running tests: a subagent runs "$FOX_RUNNER_BIN" ticket test unit / ticket test e2e (each run: after the change, after simplify, after each fix) and reads why tests fail. It does not change code: it only diagnoses, and returns only a short summary of the failures (each failing test, its cause, file:line), never the full output. You make the fixes. If a run answers waitingTest (the job waits for offline runners and the ticket gave up its runner slot), the subagent reports that and stops; then end your turn: the runner wakes you with the job's result.
- Criteria: this ticket's criteria are not proven by e2e tags; you check each one yourself once the last review found nothing major: "$FOX_RUNNER_BIN" ticket ac ACn --checked --note N, the note saying how you confirmed it (which runs, which review, what you compared). ticket ac ACn --unchecked takes one back if a later change undoes it. ticket status review refuses while any criterion is unchecked.
