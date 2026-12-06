// The conversations' work folders under board.json's local_taker.work_root (#70) do not stay
// forever: a folder with no change in local_taker.work_retention_days days (default 30) is
// removed by the picker, at most once a day, inside its pass lock and before it takes any
// work, so never while a job runs there. Only the folders the worker makes (their exact name
// form, directly under work_root) are looked at; anything else there is left alone. Links in
// a folder are removed as links: what they lead to is never read for the age nor removed.
// Each removal is written to the picker's own log (the folder's name only), never to the board.
import { chmodSync, lstatSync, readdirSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WORK_FOLDER_NAME, folderUsable, workRootOf } from "./local-list.mjs";

export const RETENTION_DAYS = 30;
/** Entries looked at in one folder: a folder with more is kept (its age is not known). */
export const WALK_MAX = 20_000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** local_taker.work_retention_days: an integer from 1 to 365; anything else is the default, with the reason. */
export function retentionOf(board) {
  const value = board?.local_taker?.work_retention_days;
  if (value === undefined || value === null) return { days: RETENTION_DAYS };
  if (Number.isInteger(value) && value >= 1 && value <= 365) return { days: value };
  return { days: RETENTION_DAYS, problem: `local_taker.work_retention_days must be an integer from 1 to 365; ${RETENTION_DAYS} days are used` };
}

/** The newest change of a folder and of everything in it, links not followed; null with more than `max` entries. */
export function newestChange(folder, max = WALK_MAX) {
  let newest = 0;
  let seen = 0;
  const stack = [folder];
  while (stack.length) {
    const path = stack.pop();
    const st = lstatSync(path);
    if (++seen > max) return null;
    newest = Math.max(newest, st.mtimeMs);
    if (st.isDirectory() && !st.isSymbolicLink()) for (const name of readdirSync(path)) stack.push(join(path, name));
  }
  return newest;
}

/** A read-only file (git's objects, say) is made writable once, then removed. */
function removeWith(remove, path) {
  try { remove(path); } catch (error) {
    if (error?.code !== "EPERM" && error?.code !== "EACCES") throw error;
    chmodSync(path, 0o666);
    remove(path);
  }
}
/** Removes a folder and what is in it, deepest first. A link or junction is removed as a link:
 * what it leads to is never touched. */
export function removeTree(top) {
  const stack = [[top, false]];
  while (stack.length) {
    const [path, emptied] = stack.pop();
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isSymbolicLink()) {
      // A link to a folder (and a junction) is a folder entry on Windows: unlink, else rmdir, removes the link only.
      try { unlinkSync(path); } catch { rmdirSync(path); }
    } else if (st.isDirectory()) {
      if (emptied) { removeWith(rmdirSync, path); continue; }
      stack.push([path, true]);
      for (const name of readdirSync(path)) stack.push([join(path, name), false]);
    } else removeWith(unlinkSync, path);
  }
}

/**
 * One clean-up, when the last one (the time in `stampFile`, a file of the picker's own) is a day
 * old or more. `real` is where a path really leads and `max` the entries looked at per folder
 * (the tests put stand-ins there). Returns what it did; never throws for one folder.
 */
export function pruneWorkFolders({ boardPath, stampFile, log, now = Date.now, real = (p) => realpathSync.native(p), max = WALK_MAX, notice = () => {} }) {
  const at = now();
  let last = NaN;
  try { last = Number(readFileSync(stampFile, "utf8").trim()); } catch { /* never run */ }
  // A clock that went back runs it again rather than never.
  if (Number.isFinite(last) && last <= at && at - last < DAY_MS) return { kind: "not-yet" };
  let board;
  try { board = JSON.parse(readFileSync(boardPath, "utf8")); } catch { return { kind: "no-board" }; }
  const work = workRootOf(board);
  if (work.root === null || work.problem) return { kind: "no-work-root" };
  const { days, problem } = retentionOf(board);
  notice(problem ?? null);
  // Written before removing: a folder that cannot be removed does not make every pass try again.
  writeFileSync(stampFile, `${at}\n`);
  let names = [];
  try { names = readdirSync(work.root); } catch { return { kind: "pruned", removed: [] }; }
  const removed = [];
  for (const name of names) {
    if (!WORK_FOLDER_NAME.test(name)) continue;
    const folder = join(work.root, name);
    try {
      const st = lstatSync(folder);
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      const newest = newestChange(folder, max);
      if (newest === null || newest >= at - days * DAY_MS) continue;
      // The same guards as the worker's: where it really leads is a plain drive path inside work_root.
      let there = null;
      try { there = real(folder); } catch { /* below */ }
      if (!folderUsable(folder, work.root, there)) { log(`kept the work folder ${name}: it leads out of local_taker.work_root`); continue; }
      removeTree(folder);
      removed.push(name);
      log(`removed the work folder ${name} (no change in ${days} days)`);
    } catch (error) {
      log(`could not remove the work folder ${name} (${error?.code ?? "error"}); it is tried again tomorrow`);
    }
  }
  return { kind: "pruned", removed };
}

/** Says a problem once, and again only when it changes (the picker's log). */
export function onceNotice(log) {
  let said = null;
  return (problem) => {
    if (problem === said) return;
    said = problem;
    if (problem) log(problem);
  };
}
