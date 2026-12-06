// The PC's list of projects (board.json `repos`), read again on every pass, and the
// owner's requests to add a repository to it (2026-12-05).
//
// The board keeps those requests as cards in the 手元だけ project LOCAL_LIST_PROJECT
// (board-worker/src/store.ts op local_list_add), titled LOCAL_LIST_TITLE + "owner/name".
// The PC's worker (workers/local-claude.mjs) finds or clones the repository and adds
// it here; the picker reads this list on every pass, so it takes the new project's
// work from the next pass without being started again.
//
// Work without a project (the board's CHAT_PROJECT, #70): read only when board.json's
// local_taker.work_root is a usable work folder, outside every repository on the list.
// The worker then runs it in a folder of its own under work_root, never in a checkout.
import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const LOCAL_LIST_PROJECT = "iris-local-list";
export const LOCAL_LIST_TITLE = "手元の管理リストに足す: ";
/** The board's project of work without a project (board-worker/src/store.ts CHAT_PROJECT, web/chat.js NO_PROJECT). */
export const CHAT_PROJECT = "chat";
const TITLE_RE = /^手元の管理リストに足す: ([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9_][A-Za-z0-9._-]{0,99})$/;

const windows = process.platform === "win32";
/** An absolute path with its root spelled out: on Windows a drive (C:\) or a share (\\server\share), never "\x" on the current drive. */
export function fullPath(p) {
  return typeof p === "string" && isAbsolute(p) && (!windows || /^([A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/.test(p));
}
/** Where a path really leads: its nearest existing folder through its links, with the rest as written. */
function realForm(p) {
  let head = resolve(p);
  const rest = [];
  for (;;) {
    try { return join(realpathSync.native(head), ...rest); } catch { /* not there: one folder up */ }
    const up = dirname(head);
    if (up === head) return null;
    rest.unshift(basename(head));
    head = up;
  }
}
/** The forms a folder is reached by: as written, and where its links lead. Case-folded on Windows. */
function forms(p) {
  const out = [resolve(p), realForm(p)].filter((f) => f !== null);
  return [...new Set(out.map((f) => (windows ? f.toLowerCase() : f)))];
}
const inside = (inner, outer) => {
  const rel = relative(outer, inner);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
};
/** True when one folder is the same as, inside, or around the other, by any of their forms. */
export function overlaps(a, b) {
  const fa = forms(a);
  const fb = forms(b);
  return fa.some((x) => fb.some((y) => inside(x, y) || inside(y, x)));
}
/** True when folder stays inside root by every form it has (a link in it that leads out does not). */
export function staysIn(folder, root) {
  const roots = forms(root);
  return forms(folder).every((f) => roots.some((r) => inside(f, r)));
}

/**
 * board.json's local_taker.work_root, the folder work without a project runs under:
 * { root: null } when it is not set, { root } when it can be used, { problem } when it
 * cannot (not a full path, or the same as, inside or around a repository on the list).
 */
export function workRootOf(board) {
  const root = board?.local_taker?.work_root;
  if (root === undefined || root === null || root === "") return { root: null };
  if (!fullPath(root)) return { problem: "board.json の local_taker.work_root が絶対パスではない" };
  for (const repo of Array.isArray(board?.repos) ? board.repos : []) {
    if (!repo || typeof repo.path !== "string" || !isAbsolute(repo.path)) continue;
    if (overlaps(root, repo.path)) return { problem: `board.json の local_taker.work_root が、管理リストのリポジトリのフォルダ（${repo.path}）と重なる` };
  }
  return { root: resolve(root) };
}

/** The project names of board.json's repos: its `project`, or the folder's last part (as the launcher names them). */
export function repoProjects(board) {
  const out = [];
  for (const repo of Array.isArray(board?.repos) ? board.repos : []) {
    if (!repo || typeof repo !== "object") continue;
    const named = typeof repo.project === "string" ? repo.project.trim() : "";
    const leaf = typeof repo.path === "string" && isAbsolute(repo.path) ? repo.path.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) : "";
    const name = named || leaf;
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * The projects to read this pass: board.json's repos, the work without a project when
 * local_taker.work_root can be used, and the list requests. When board.json cannot be
 * read, the list the picker was started with (PICKER_PROJECTS), so a half-written file
 * never turns the picker into one that reads every project.
 */
export function projectsNow(boardPath, fallback, read = (p) => readFileSync(p, "utf8")) {
  let names;
  let noProject = false;
  try {
    const board = JSON.parse(read(boardPath));
    names = repoProjects(board);
    const work = workRootOf(board);
    noProject = !work.problem && work.root !== null;
  } catch { names = [...fallback]; }
  // Never an empty list: that would read every project. With nothing listed, only the list requests.
  // The no-project marker is never taken as a repository's name (a folder called "chat").
  return [...names.filter((n) => n !== LOCAL_LIST_PROJECT && n !== CHAT_PROJECT), ...(noProject ? [CHAT_PROJECT] : []), LOCAL_LIST_PROJECT];
}

/** The repository an "add to the list" title names, or null when it is not exactly that form. */
export function listRepo(title) {
  const m = TITLE_RE.exec(String(title ?? ""));
  if (!m || m[2] === "." || m[2] === ".." || /\.git$/i.test(m[2])) return null;
  return { owner: m[1], name: m[2] };
}
