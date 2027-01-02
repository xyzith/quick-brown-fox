---
name: onboarding
description: What a repo needs to work with Quick Brown Fox (the ticket system) - .fox/test-unit and test-e2e (TAP, --list, file arguments, FOX-N ACn tags), worktree-setup, accept-check, lore/ (background knowledge), art/gallery.json (what the repo's page shows), the owner's Repos settings and deploy script. Load when a .fox script is missing or has to be written, or to set up lore/ or art/gallery.json.
---

# Connecting a repo to Quick Brown Fox

Quick Brown Fox is the ticket system: its hub holds the tickets, its runners (one or more machines) run a claude session per ticket in a git worktree of the repo. This document is everything a repo needs for that, whichever repo it is. Part 1 is files committed in the repo (a ticket session can write them); part 2 is settings only the owner can make.

If your ticket does not ask for these files and one you need is missing, do not add it on your own: report one ticket blocker that names every file you miss.

| What | Where | Needed? |
|---|---|---|
| `.fox/test-unit` | committed in the repo | yes: `ticket test unit` runs it |
| `.fox/test-e2e` | committed in the repo | yes: `ticket test e2e` runs it |
| `.fox/worktree-setup` | committed in the repo | only if a fresh checkout needs a setup step, e.g. installing dependencies |
| `.fox/accept-check` | committed in the repo | only if Accept should check the merged result before it pushes |
| `AGENTS.md` | the repo's root | recommended: the repo's own rules, which ticket sessions follow |
| `lore/` | committed in the repo | only if the repo has background knowledge to keep: characters, a world, terms |
| `art/gallery.json` | committed in the repo | only if the repo's page should show pictures, animations or documents outside `lore/` |
| Name, Git URL, Path | the Repos tab of the Quick Brown Fox web page, by the owner | yes |
| Deploy script | the repo's page in the Repos tab, by the owner | only if Accept should deploy something |

## 1. In the repo

### Test scripts: what both must do

- They are bash scripts; the runner runs `bash .fox/test-unit` with the repo's top level as the working directory. No `FOX_*` variable is set.
- Print TAP on stdout. The runner reads the summary lines `# pass N` and `# fail N` (and `# skipped N`) for the counts (several are added up), and the `ok …` / `not ok …` lines for the test names. Node's `node --test --test-reporter=tap` prints exactly this; for another test tool use its TAP reporter and print those summary lines yourself if it does not.
- Exit 0 only when everything passed.
- A ticket's run is killed after 28 minutes; in the daily full test (both scripts in full, on the base branch) each script has 60 minutes. A killed run keeps the counts of the tests that finished and is marked timed out.
- `TMPDIR` is an empty directory of this run's own, removed when the run ends (passed, failed or killed): tests may leave files there, and must make their temporary files under it, not under a fixed `/tmp`.
- They run in the sandbox described below: what they need must be in the checkout, the package caches or installed on the machine.
- Do not count on files that are only on this machine. When the runner's clone has the remote `fox-sync` (every clone Quick Brown Fox makes has it), the tests run in a new temporary checkout, possibly on another machine: it has the files of your worktree that git does not ignore (committed or not) plus what `.fox/worktree-setup` makes, nothing else.

### The sandbox

Every `.fox/` script a runner runs, and the ticket's session itself, runs in a bubblewrap sandbox:

- Writable: the checkout, `/tmp` (the run's own, empty directory, also `TMPDIR`) and the package caches `~/.npm`, `~/.cache` (except Playwright's browsers in `~/.cache/ms-playwright`) and `~/.cargo`'s `registry` and `git`. The rest of home is read-only, so a script cannot install a tool there: a tool the repo needs on every runner is a manual step (`ticket manual`).
- Not there: `~/.ssh`, the `gh` login, `~/.git-credentials`, `~/.netrc`, Claude's logins and `~/.claude.json`, and the ticket system's own settings and data. A script cannot fetch from or push to a remote that needs a login.
- Not possible: `sudo`, `systemctl --user`, D-Bus, a program of a Windows host, seeing or ending a process outside. When the script ends, whatever it left running ends too.
- git: commits work, the repo's `.git/config` and hooks cannot be changed. What needs more than a commit fails: `git worktree add`, `git submodule update --init`, `git branch -D`, `git gc`. Tests that need those make a repo of their own under `TMPDIR`. `git cherry-pick` and `git rebase` do their work but report that `packed-refs.lock` cannot be created and leave `CHERRY_PICK_HEAD`; when `git log` shows the commits are there, clear it with `rm -f "$(git rev-parse --git-path CHERRY_PICK_HEAD)"`.
- The network works as usual, a port on `127.0.0.1` is the machine's.

The Claude cloud runs the same scripts without this sandbox. The deploy script is not in it either.

### `.fox/test-unit`

Takes no arguments and always runs every unit test. Example for a Node repo:

```bash
#!/usr/bin/env bash
set -euo pipefail
node --test --test-reporter=tap test/*.test.js
```

### `.fox/test-e2e`

Called in three ways:

- no arguments: run every e2e test (only the daily full test calls it so; a ticket always names files);
- `--list`: print the e2e test files, one per line, relative to the repo's top level, and exit without running any (60 seconds at most);
- one or more of those files: run only them. `ticket test e2e --file F` uses `--list` to check F first, then passes it.

Example for a Node repo with its e2e tests in `e2e/`:

```bash
#!/usr/bin/env bash
set -euo pipefail
list() { find e2e -name '*.test.js' | sort; }
if [[ "$#" -eq 1 && "$1" == --list ]]; then
	list
	exit
fi
# No arguments: every file (file names without spaces).
[[ "$#" -gt 0 ]] || set -- $(list)
# With no file at all, node --test would pick up other tests by itself.
[[ "$#" -gt 0 ]] || { echo "no e2e tests found" >&2; exit 1; }
node --test --test-reporter=tap "$@"
```

Have the script find the files itself, so that a new test file needs no change to it.

Optional: run a file that failed once more and print only its last result, with a `# flaky: <path> …` line when it passed the second time, so that an unsteady test does not stop a ticket. Write what failed the first time after the path: the daily full test's record shows it and counts how often each file was flaky.

Optional: print `# file done <path>` (the path as `--list` prints it) on a line of its own each time a test file has ended, passed or failed. When a run is killed at its time limit, the ticket then lists the files that had not finished.

Optional: print `# file time <path> <seconds>` (such as `# file time test/e2e/login.test.js 4.2`, a rerun included, a path without spaces) on a line of its own for each test file. The Tests tab then shows the e2e total time and the slowest files.

Test names carry the ticket and the acceptance criterion they prove, in square brackets: `the toggle is kept after a reload [FOX-42 AC1]`; a test that proves several has several tags, `[FOX-42 AC1] [FOX-42 AC2]`. A run marks a criterion of the running ticket as passing when every test tagged with it passed. Tags of other tickets, a bare `[AC1]` and skipped or todo tests count for no criterion.

### `.fox/worktree-setup` (optional)

Runs with bash in every new worktree, before claude starts there, and in the temporary checkout before the tests. A new worktree has only committed files, so this is the place to install dependencies (`npm ci`) or make other ignored files. At most 15 minutes. Its environment has `FOX_MAIN_REPO` (the runner's clone of the repo), `FOX_WORKTREE`, `FOX_BRANCH` and `FOX_BASE` (in the temporary checkout of a test run the branch is empty and the base is a commit id, so do not depend on them). It also runs before `.fox/accept-check`. If it fails, a session still starts, with a note about it; a test run or the Accept fails.

```bash
#!/usr/bin/env bash
set -euo pipefail
npm ci
```

It also prepares the repo in the Claude cloud, when the owner turned on 「Claude cloud」 in the repo's row in the Tests tab: the daily full test and the tickets' e2e then run there. `FOX_CLOUD` is `1` there and unset everywhere else. Each cloud run is a new machine with only common tools, and the script runs as root: install what the tests need beyond the repo there, such as a browser or system packages (`apt-get update` first). Downloads work only from hosts the owner's cloud environment allows; name the ones you need in a manual step (`ticket manual`).

```bash
if [[ -n ${FOX_CLOUD:-} ]]; then
	apt-get update && apt-get install -y some-package
fi
```

A file that must not be committed (such as `.env`) must be in `.gitignore`: a test run commits every file git does not ignore to a temporary ref and pushes it to the remote. The setup script can copy such a file from `"$FOX_MAIN_REPO"`, but only the owner can put it there, in the clone on every runner: that is a manual step (`ticket manual`).

### `.fox/accept-check` (optional)

Runs with bash on every Accept, after the ticket is squashed onto the base branch and before that is pushed: two tickets that each pass their tests and merge without a conflict can still break each other. It runs in a new temporary checkout of the squash, after `.fox/worktree-setup`, with that checkout's top level as the working directory; no `FOX_*` variable is set. At most 20 minutes, and the repo's next Accept waits for it, so keep it to quick checks such as types and lint.

Exit 0 lets the Accept go on. Anything else (a failed worktree-setup too) fails it: nothing is merged, pushed or deployed, the ticket stays in review, and its event shows the end of the output. When the base branch moved on before the push, the squash is made again on top of it and checked again. Without this script, Accept pushes the squash unchecked.

```bash
#!/usr/bin/env bash
set -euo pipefail
npm run typecheck
```

### `AGENTS.md`

Quick Brown Fox's instructions hold for any repo, so they leave what differs between repos to the repo's own rules. Say in `AGENTS.md`, or in documents it points to, what applies to the repo: where new e2e tests go, the command that checks its documents (if it has one; a docs ticket runs it), and how a one-time migration is written (if it has data outside the repo).

### `lore/` (optional)

Background knowledge the owner has settled, so that every session that writes text, draws or builds a game works from the same facts. Markdown files, in the same place in every repo:

- `lore/characters/<character>.md`: who a character is: identity, origin, personality, way of speaking, relations to other characters.
- `lore/world.md`: the world the repo's content is set in.
- `lore/glossary.md`: the repo's terms, one or two sentences each, with the official spelling.

In `glossary.md` each term is one item of a bullet list, its other names in brackets behind it (may be left out), then a colon and the explanation:

```markdown
- **Rigging**（binding, skinning）：ties a picture to its bones, so that moving a bone moves the picture.
- **USD**: the file format scenes are exchanged in.
```

The page marks these terms, and every character of `lore/characters/` by its name, in the repo's tickets, documents and chats, and in every report. Pointing at one shows a card with its explanation (a character's: the first paragraph of its file, and its reference picture); another name opens the same card. Terms match as written, upper and lower case included; a term in Latin letters or digits only as a whole word. The card reads the explanation as markdown, where an image is only a link. An item in any other form is not marked.

Create a file only when there is something to put in it; no empty files. How a character looks and is drawn does not go here but in the repo's art settings (`art/characters/<character>/setting.md`, unless its `AGENTS.md` names another place). Write each fact on one side only, and near the top of each of the two files point to the other. Begin the `lore/` one with a sentence on who the character is, before the pointer: its first paragraph is what the card shows.

Sessions edit these files from what the owner says; the owner mostly only reads them. Never make up what they do not say: when your work needs it, ask the owner first, then write the answer down.

Nothing loads `lore/` by itself, so add one line to the repo's `AGENTS.md` that says what is there and when to read it, for example:

```markdown
- `lore/`: background knowledge (`world.md`: the world; `glossary.md`: terms and their official spelling). Read the file that applies before you write character lines or UI text, draw a character or name something; other work does not need it. What it does not say, ask the owner; do not make it up.
```

The repo's page in the Repos tab shows these files, read only, as pushed on the base branch; a character's file is shown under `art/characters/<character>/reference.webp` when the repo has that picture.

If the repo has a check on where documents may be, let it accept `lore/`.

### Documents, characters and `art/gallery.json` (optional)

The repo's page in the Repos tab also shows its documents, characters and art, each on a page with its own address (`#/repos/<name>/docs`, `/characters`, `/art`, and one for every document and character), as pushed on the base branch and read anew each time one of these lists is opened. The repo owns all of it: Quick Brown Fox only shows and plays what is there. It knows nothing about any one repo, runs none of the repo's code or pages, and changes nothing. The places are the same in every repo and cannot be set:

- `lore/characters/<character>.md`: who a character is (see above).
- `art/characters/<character>/setting.md`: how the character looks and is drawn.
- `art/characters/<character>/reference.webp`: its reference picture.
- `art/style.md`: the drawing style.
- `art/gallery.json`: which other pictures, animations and documents the page shows.

The documents are plain markdown, the pictures plain pictures: no field in them is there for Quick Brown Fox. What only the page needs goes in `art/gallery.json`, nowhere else.

A character is a name under `lore/characters/` or `art/characters/`; one of the two is enough. The page calls it by the title of its `lore/` file, else by the folder's name. Opening it shows both texts, the reference picture and the entries of the list that name it. Entries that name no character stand on the Art page, in the list's order.

The Documents page lists every `.md` under `lore/` by itself, by its first `# ` title or else its file name. List a document in `docs` to show one from anywhere else in the repo, or to give one under `lore/` another title or a group; it then shows once.

```json
{
	"items": [
		{ "title": "Standing", "path": "art/characters/ash/standing.webp", "character": "ash" },
		{ "title": "Breathing", "path": "assets/ash/breathing.json", "character": "ash" },
		{ "title": "Walking", "path": "assets/ash/walk.webp", "character": "ash", "frame": { "width": 512, "ms": 83 } },
		{ "title": "Harbour", "path": "assets/harbour.webp", "keyword": "Harbour" }
	],
	"docs": [
		{ "title": "How we write", "path": "docs/language.md", "group": "Writing" },
		{ "title": "The harbour town", "path": "lore/world.md" }
	]
}
```

Either list may be left out. In `items`:

- `title`: what stands under the picture.
- `path`: the file, from the repo's root; a committed file, not a link. A `.png`, `.jpg`, `.jpeg`, `.gif` or `.webp` is a picture; a `.json` is motion data (piece pictures in the same folder, moved by numbers), the format `ticket blocker --image FILE.json` takes. Nothing else can be listed here.
- `character` (optional): the character's file name under `lore/characters/` without `.md`, or its folder under `art/characters/`.
- `keyword` (optional): a term of `lore/glossary.md` (any of its names) or a character's name, whose card then shows this picture or animation. A title alone makes no keyword.
- `frame` (only for a frame-by-frame animation: one picture with its frames in one row, left to right): `width` is one frame's width in pixels, `ms` how long a frame shows, one number for all or a list with one per frame. The picture's width must be a whole number of frames.

In `docs`:

- `title`: what the document is called in the list.
- `path`: a `.md` file anywhere in the repo, from its root; a committed file, not a link, listed once. Listing it lets the page read it; no other kind of file can be listed.
- `group` (optional): the heading it stands under. Groups come in the order the list first names them; documents without one come last, in the list's order, then the unlisted ones of `lore/`.

An entry that is wrong, or whose file is missing, says so on the page; the others still show. A ticket that settles art (a new picture or animation, one moved or removed, other frame times) updates `art/gallery.json` in the same ticket.

### Ticket numbers

Ticket numbers do not depend on the repo: one series, `FOX-N`, for every repo. A repo has no prefix of its own; test tags and references always say `FOX-N`. Commits carry no ticket number: Accept squashes a ticket into one commit titled `feat: …`, `fix: …`, `refactor: …`, `docs: …` or `art: …` after its kind, and the ticket records that commit's hash (find the ticket of a commit with `ticket list --query <hash>`).

### Check it

Once the scripts are written, run `"$FOX_RUNNER_BIN" ticket test unit` and `"$FOX_RUNNER_BIN" ticket test e2e --file F` with one file, then with two: the counts in the answer must match the tests that ran, and the criteria must be the tagged ones. `bash .fox/test-e2e --list` must print every e2e file. The runner refuses `ticket test e2e` without `--file`, so the call with no arguments is never run in a ticket: read in the script that it takes the whole list.

## 2. By the owner, in the Quick Brown Fox web page

A ticket session cannot do these and need not: it only tells the owner (`ticket manual`) if one is missing.

1. Repos tab → Add repo: Name (letters, digits, `.`, `_`, `-`), Git URL, Path (where each runner keeps its clone, relative to its home; `work/<name>` unless changed). Name and Path cannot be changed later. Every runner's machine must be able to fetch from and push to the Git URL. A runner clones the repo the first time it needs it, with the remote named `fox-sync`; a clone made by hand at that path must have that remote too.
2. The repo's page in the Repos tab → Deploy script: bash, run after Accept has merged the ticket and pushed the base branch. It is a setting of the page, not a file in the repo: a committed `.fox/deploy` is not run. Empty means nothing is deployed.
   - "Write with agent" on that page opens a conversation that reads the repo, asks where to deploy and proposes a script; nothing is saved until the owner uses the proposal and presses Save.
   - It runs on the runner chosen in "Deploy on" on the same page, or, with none chosen, on the runner the ticket ran on; in that runner's clone of the repo, for at most 20 minutes, with `FOX_TICKET` (the ticket's number) and `FOX_RUNNER_STATE` (the runner's state directory, with the log in `deploys/ticket-<number>.log`).
   - A non-zero exit shows as "Accept failed"; the merge stays, and pressing Accept again runs only the deploy.
3. Both are saved by a browser paired with the runners, which signs them; a runner neither clones nor deploys from unsigned settings.
