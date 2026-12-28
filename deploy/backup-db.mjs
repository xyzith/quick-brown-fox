// Snapshot hub.db (FOX-42). Run daily on the hub host by the user unit
// fox-backup.service (timer fox-backup.timer); plain node, no
// node_modules, so it runs even when a deploy is half done.
//
//   node deploy/backup-db.mjs
//   node deploy/backup-db.mjs --before <migration id>
//
// --before (FOX-76: the hub runs it at start before its pending one-time
// migrations): writes hub-YYYY-MM-DD-before-<id>.db instead, outside the
// daily rotation (so a later run that day cannot replace it) and keeps the
// newest KEEP of those by name.
//
// FOX_DB: the hub's database (default ~/.local/state/fox/hub.db, as
// hub/src/main.ts; the unit runs in hub/ like the hub, so a relative path
// means the same file). Writes ~/.local/state/fox/backup/hub-YYYY-MM-DD.db
// (always there, wherever the DB is, so deploy/fetch-backup.sh finds it; local
// date; a second run the same day replaces that day's file) with VACUUM INTO,
// which is a consistent copy even while the hub writes (WAL), then keeps the
// newest KEEP snapshots by name and deletes the older ones. Nothing else in
// the directory is touched.
import { chmodSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const KEEP = 7;
const DAILY = /^hub-\d{4}-\d{2}-\d{2}\.db$/;
const BEFORE = /^hub-\d{4}-\d{2}-\d{2}-before-[\w.-]+\.db$/;

const flag = process.argv.indexOf("--before");
const before = flag === -1 ? undefined : process.argv[flag + 1];
if (before !== undefined && !/^[\w.-]+$/.test(before)) {
	console.error(`backup-db: bad migration id ${JSON.stringify(before)}`);
	process.exit(2);
}
const SNAPSHOT = before ? BEFORE : DAILY;

const db =
	process.env.FOX_DB?.trim() ||
	join(homedir(), ".local/state/fox/hub.db");
const dir = join(homedir(), ".local/state/fox/backup");
const pad = (n) => String(n).padStart(2, "0");
const now = new Date();
const name = `hub-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}${before ? `-before-${before}` : ""}.db`;

mkdirSync(dir, { recursive: true });
chmodSync(dir, 0o700);
// VACUUM INTO refuses an existing file, and a half-written one must never
// look like a snapshot: write a temp name, then rename over the day's file.
// One fixed name (the unit is oneshot): a run killed mid-copy leaves at most
// this file, and the next run removes it first.
const tmp = join(dir, ".hub.tmp");
rmSync(tmp, { force: true });
const src = new DatabaseSync(db, { readOnly: true });
try {
	src.exec("PRAGMA busy_timeout = 10000");
	src.prepare("VACUUM INTO ?").run(tmp);
} finally {
	src.close();
}
chmodSync(tmp, 0o600);
renameSync(tmp, join(dir, name));

const old = readdirSync(dir)
	.filter((f) => SNAPSHOT.test(f))
	.sort()
	.slice(0, -KEEP);
for (const f of old) rmSync(join(dir, f));
console.log(
	`snapshot ${join(dir, name)}${old.length ? `; removed ${old.join(", ")}` : ""}`,
);
