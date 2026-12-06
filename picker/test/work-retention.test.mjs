// Tests for src/work-retention.mjs: the conversations' work folders under local_taker.work_root
// are removed after local_taker.work_retention_days without a change (#70). Every folder,
// name and time is synthetic; links are junctions on Windows and symlinks elsewhere.
import { chmodSync, existsSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newestChange, onceNotice, pruneWorkFolders, removeTree, retentionOf } from "../src/work-retention.mjs";
import { readWorkFolders, writeWorkFolders } from "../src/local-list.mjs";

let passed = 0;
const failures = [];
function check(name, condition, detail = "") {
  if (condition) passed += 1;
  else failures.push(`${name}${detail ? ` -- ${detail}` : ""}`);
}

const DAY = 24 * 60 * 60 * 1000;
const link = (target, path) => symlinkSync(target, path, "junction");
/** Gives a folder and everything in it (links as links, never what they lead to) the time `ms`. */
function age(path, ms) {
  const st = lstatSync(path);
  if (st.isDirectory() && !st.isSymbolicLink()) for (const name of readdirSync(path)) age(join(path, name), ms);
  (st.isSymbolicLink() ? lutimesSync : utimesSync)(path, ms / 1000, ms / 1000);
}

const root = mkdtempSync(join(process.env.BOARD_TEST_TEMP || tmpdir(), "work-retention-test-"));
try {
  const checkout = join(root, "checkout");
  const work = join(root, "iris-work");
  const outside = join(root, "outside");
  const outside2 = join(root, "outside2");
  for (const d of [checkout, work, outside, outside2]) mkdirSync(d);
  writeFileSync(join(outside, "keep.txt"), "the owner's file, changed today");
  writeFileSync(join(outside2, "keep.txt"), "x");
  const boardJson = join(root, "board.json");
  const board = (extra = {}) => ({ repos: [{ path: checkout, project: "demo" }], local_taker: { work_root: work, ...extra } });
  writeFileSync(boardJson, JSON.stringify(board()));
  const stampFile = join(root, "picker-state.json.prune");
  const T = Date.now();
  const OLD = T - 40 * DAY;
  const name = (n) => `backlog_${n}-${"0123456789abcdef"}`;

  // a: old, with files, a folder, a read-only file and a link to a folder outside work_root (changed today).
  const a = join(work, name("aaaa"));
  mkdirSync(join(a, "sub"), { recursive: true });
  writeFileSync(join(a, "a.txt"), "x");
  writeFileSync(join(a, "sub", "b.txt"), "x");
  writeFileSync(join(a, "ro.txt"), "x");
  chmodSync(join(a, "ro.txt"), 0o444);
  link(outside, join(a, "link"));
  age(a, OLD);
  // b: an old folder with one file changed today.
  const b = join(work, name("bbbb"));
  mkdirSync(b);
  writeFileSync(join(b, "old.txt"), "x");
  age(b, OLD);
  writeFileSync(join(b, "new.txt"), "x");
  utimesSync(b, OLD / 1000, OLD / 1000);
  // c, e: old folders whose names the worker never makes; d: an old file with the folders' name form.
  const c = join(work, "keep-me");
  const e = join(work, `backlog_eeee-${"0123456789abcde"}`);
  for (const f of [c, e]) { mkdirSync(f); age(f, OLD); }
  const d = join(work, name("dddd"));
  writeFileSync(d, "x");
  age(d, OLD);
  // f: a link directly under work_root with the folders' name form, to a folder outside.
  const f = join(work, name("ffff"));
  link(outside2, f);
  lutimesSync(f, OLD / 1000, OLD / 1000);
  // g: old, but where it really leads is outside work_root (a stand-in for a link swapped in on the way).
  const g = join(work, name("gggg"));
  mkdirSync(g);
  age(g, OLD);
  const real = (p) => (p === g ? outside : realpathSync.native(p));
  // Not made by the worker (not on work_root's list), with a name of the same form: e.g. a cargo cache folder.
  const foreign = join(work, "index_crates_io-6f17d22bba15001f");
  mkdirSync(foreign);
  age(foreign, OLD);
  // The worker's list: the folders it made, and one that is gone since.
  const register = (...names) => writeWorkFolders(work, new Set([...readWorkFolders(work), ...names]));
  register(name("aaaa"), name("bbbb"), name("dddd"), name("ffff"), name("gggg"), name("gone"));
  // Names of another form written on the list (by hand, say) are not taken from it.
  writeFileSync(join(work, ".iris-work-folders"), `${readFileSync(join(work, ".iris-work-folders"), "utf8")}keep-me\nbacklog_eeee-0123456789abcde\n`);

  const logs = [];
  const log = (m) => logs.push(m);
  let r = pruneWorkFolders({ boardPath: boardJson, stampFile, log, now: () => T, real });
  check("an old work folder is removed, links in it as links", r.kind === "pruned" && JSON.stringify(r.removed) === JSON.stringify([name("aaaa")]) && !existsSync(a), JSON.stringify(r));
  check("the folder a link in it led to, outside work_root, is untouched (its age not read, nothing removed)",
    existsSync(join(outside, "keep.txt")) && readdirSync(outside).length === 1);
  check("a folder with a change inside it within the retention is kept", existsSync(join(b, "new.txt")) && existsSync(join(b, "old.txt")));
  check("only folders of the worker's name form are looked at", existsSync(c) && existsSync(e) && existsSync(d));
  check("a link directly under work_root is left alone, and what it leads to too", lstatSync(f).isSymbolicLink() && existsSync(join(outside2, "keep.txt")));
  check("a folder that really leads out of work_root is kept, and said so", existsSync(g) && logs.some((m) => m.includes(name("gggg")) && m.startsWith("kept")));
  check("each removal is in the picker's log by the folder's name only",
    logs.some((m) => m === `removed the work folder ${name("aaaa")} (no change in 30 days)`) && !logs.some((m) => m.includes(root)), JSON.stringify(logs));
  check("a folder the worker did not make is never removed, whatever its name", existsSync(foreign));
  const listed = readWorkFolders(work);
  check("removed, gone and no-longer-folder names leave the list; kept folders stay on it",
    !listed.has(name("aaaa")) && !listed.has(name("gone")) && !listed.has(name("dddd")) && !listed.has(name("ffff")) &&
    listed.has(name("bbbb")) && listed.has(name("gggg")) && existsSync(d) && lstatSync(f).isSymbolicLink(), JSON.stringify([...listed]));

  // At most once a day.
  const i = join(work, name("iiii"));
  mkdirSync(i);
  age(i, OLD);
  register(name("iiii"));
  r = pruneWorkFolders({ boardPath: boardJson, stampFile, log, now: () => T + 60 * 60 * 1000, real });
  check("within a day of the last clean-up nothing is looked at", r.kind === "not-yet" && existsSync(i));
  r = pruneWorkFolders({ boardPath: boardJson, stampFile, log, now: () => T + DAY + 60 * 1000, real });
  check("a day later the next clean-up runs", r.kind === "pruned" && !existsSync(i) && existsSync(b) && existsSync(g), JSON.stringify(r));

  // The age is the newest change of everything in the folder; more entries than the cap: not known, kept.
  const many = join(root, "many");
  mkdirSync(many);
  for (let n = 0; n < 5; n += 1) writeFileSync(join(many, `${n}.txt`), "x");
  age(many, OLD);
  check("the age is the newest change in the folder", Math.abs(newestChange(many) - OLD) < 2000);
  check("a folder with more entries than the cap has no known age", newestChange(many, 3) === null);
  const capped = join(work, name("cccc"));
  mkdirSync(capped);
  for (let n = 0; n < 5; n += 1) writeFileSync(join(capped, `${n}.txt`), "x");
  age(capped, OLD);
  register(name("cccc"));
  const told = new Set();
  const before = logs.length;
  for (const day of [0, 2]) {
    rmSync(stampFile, { force: true });
    r = pruneWorkFolders({ boardPath: boardJson, stampFile, log, now: () => T + day * DAY, real, max: 3, told });
  }
  check("a folder past the cap is kept, and the log says so once", existsSync(capped) && !r.removed.includes(name("cccc")) &&
    logs.slice(before).filter((m) => m.includes(name("cccc")) && m.includes("more than 3 entries")).length === 1, JSON.stringify(logs.slice(before)));

  // The retention: 1 to 365 days, else the default with the reason in the log, said once.
  check("the retention is read from board.json, 30 days by default",
    retentionOf({}).days === 30 && retentionOf(board({ work_retention_days: 7 })).days === 7 && !retentionOf(board({ work_retention_days: 365 })).problem);
  check("a retention that is not an integer from 1 to 365 is the default, with the reason",
    [0, 366, 1.5, "7", -1].every((v) => retentionOf(board({ work_retention_days: v })).days === 30 && retentionOf(board({ work_retention_days: v })).problem));
  const said = [];
  const notice = onceNotice((m) => said.push(m));
  writeFileSync(boardJson, JSON.stringify(board({ work_retention_days: "seven" })));
  for (const day of [3, 4]) pruneWorkFolders({ boardPath: boardJson, stampFile, log, now: () => T + day * DAY, real, notice });
  check("a wrong retention is said in the picker's log once", said.length === 1 && said[0].includes("work_retention_days"), JSON.stringify(said));
  const week = join(work, name("wwww"));
  mkdirSync(week);
  age(week, T - 10 * DAY);
  register(name("wwww"));
  writeFileSync(boardJson, JSON.stringify(board({ work_retention_days: 7 })));
  r = pruneWorkFolders({ boardPath: boardJson, stampFile, log, now: () => T + 6 * DAY, real });
  check("with 7 days, a folder unchanged for longer is removed", !existsSync(week), JSON.stringify(r));

  // Without a usable work_root nothing is looked at, and the day is not used up.
  rmSync(stampFile);
  writeFileSync(boardJson, JSON.stringify({ ...board(), local_taker: { work_root: join(checkout, "iris-work") } }));
  r = pruneWorkFolders({ boardPath: boardJson, stampFile, log, now: () => T + 10 * DAY, real });
  check("a work_root that cannot be used is not cleaned", r.kind === "no-work-root" && !existsSync(stampFile) && existsSync(b));

  // removeTree by itself: a link at the top is removed as a link.
  const top = join(root, "top-link");
  link(outside, top);
  removeTree(top);
  check("removing a link removes the link only", !existsSync(top) && existsSync(join(outside, "keep.txt")));
} finally {
  try { removeTree(root); } catch (error) { console.log(`could not remove ${root}: ${error.message}`); }
}

console.log(`work-retention.test: ${passed} passed, ${failures.length} failed`);
for (const failure of failures) console.log(`  FAIL ${failure}`);
process.exitCode = failures.length === 0 ? 0 : 1;
