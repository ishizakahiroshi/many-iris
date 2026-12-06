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
// local_taker.work_root is a usable work folder, outside every repository on the list,
// every git checkout and the repository roots. The worker then runs it in a folder of
// its own under work_root, never in a checkout. The picker also reads NO_PROJECT_POLL,
// a name no project can have: that read is how the board knows this PC takes such work
// (an older picker never sends it, even when a repository on its list is called "chat").
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const LOCAL_LIST_PROJECT = "iris-local-list";
export const LOCAL_LIST_TITLE = "手元の管理リストに足す: ";
/** The board's project of work without a project (board-worker/src/store.ts CHAT_PROJECT, web/chat.js NO_PROJECT). */
export const CHAT_PROJECT = "chat";
/** The read that tells the board this PC takes work without a project (board-worker/src/rules.ts NO_PROJECT_POLL).
 * The board refuses it as a project's name; it holds no work. */
export const NO_PROJECT_POLL = "iris:no-project";
const TITLE_RE = /^手元の管理リストに足す: ([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9_][A-Za-z0-9._-]{0,99})$/;

const windows = process.platform === "win32";
/** True when a part of the path ends with a dot or a space (Windows drops them: "a." and "a" are one folder). */
export function oddSegments(p) {
  return String(p).split(/[\\/]+/).filter(Boolean).some((part) => /[. ]$/.test(part));
}
/**
 * A work folder's path in plain form, or null. On Windows only a drive path (D:\x); the
 * "\\?\" form of one is taken without the prefix; shares (\\server\share, \\localhost\D$\x)
 * and other device paths are not. No part may end with a dot or a space.
 */
export function plainFolder(p) {
  if (typeof p !== "string" || !p) return null;
  let s = p;
  if (windows) {
    if (/^[\\/]{2}/.test(s)) {
      if (/^[\\/]{2}\?[\\/][A-Za-z]:[\\/]/.test(s)) s = s.slice(4);
      else return null;
    }
    if (!/^[A-Za-z]:[\\/]/.test(s)) return null;
    if (oddSegments(s.slice(3))) return null;
  } else if (!isAbsolute(s) || oddSegments(s)) return null;
  return resolve(s);
}
/** True when the folder or one of the folders above it holds a git checkout (.git as a folder or a file). */
export function inCheckout(p) {
  for (const start of [resolve(p), realForm(p)].filter((f) => f !== null)) {
    for (let dir = start; ; dir = dirname(dir)) {
      if (existsSync(join(dir, ".git"))) return true;
      if (dirname(dir) === dir) break;
    }
  }
  return false;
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

/** True when a repository on the list is named "chat" (its project, or its folder): the no-project
 * work's name on the board. Which one is meant is not guessed: work without a project is refused. */
function chatNamedRepo(board) {
  return (Array.isArray(board?.repos) ? board.repos : []).some((repo) => repo && typeof repo === "object" && [
    typeof repo.project === "string" ? repo.project.trim() : "",
    typeof repo.path === "string" ? repo.path.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) : "",
  ].some((name) => name.toLowerCase() === CHAT_PROJECT));
}

/**
 * board.json's local_taker.work_root, the folder work without a project runs under:
 * { root: null } when it is not set, { root } when it can be used, { problem } when it
 * cannot: not a plain drive path, a part ending with a dot or a space, inside a git
 * checkout, the same as, inside or around a repository on the list or a repository root
 * (local_taker.repo_roots), or a repository on the list called "chat".
 */
export function workRootOf(board) {
  const raw = board?.local_taker?.work_root;
  if (raw === undefined || raw === null || raw === "") return { root: null };
  const root = plainFolder(raw);
  // Also where its links lead: a link to a folder whose name ends with a dot or a space is no better.
  if (root === null || oddSegments(realForm(root) ?? root)) return { problem: "board.json の local_taker.work_root が、ドライブから書いた絶対パスではない（共有フォルダ・デバイスのパス・最後が点や空白の名前は使えない）" };
  if (chatNamedRepo(board)) return { problem: "board.json の repos に chat という名前の案件があるので、案件の決まっていない仕事は受けない" };
  if (inCheckout(root)) return { problem: "board.json の local_taker.work_root が、git のリポジトリの中にある" };
  const repos = (Array.isArray(board?.repos) ? board.repos : []).map((r) => r?.path);
  const roots = [board?.local_taker?.repo_roots?.public, board?.local_taker?.repo_roots?.private];
  for (const folder of [...repos, ...roots]) {
    if (typeof folder !== "string" || !isAbsolute(folder)) continue;
    if (overlaps(root, folder)) return { problem: `board.json の local_taker.work_root が、リポジトリのフォルダか置き場（${folder}）と重なる` };
  }
  return { root };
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
 * NO_PROJECT_POLL comes first: a pass stops at the first project with work (runPass), and
 * the board must see this read on every pass, however busy the other projects are.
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
  // The no-project names are never taken from the list of repositories (a folder called "chat").
  const repos = names.filter((n) => n !== LOCAL_LIST_PROJECT && n !== CHAT_PROJECT && n !== NO_PROJECT_POLL);
  return noProject ? [NO_PROJECT_POLL, ...repos, CHAT_PROJECT, LOCAL_LIST_PROJECT] : [...repos, LOCAL_LIST_PROJECT];
}

/** The repository an "add to the list" title names, or null when it is not exactly that form. */
export function listRepo(title) {
  const m = TITLE_RE.exec(String(title ?? ""));
  if (!m || m[2] === "." || m[2] === ".." || /\.git$/i.test(m[2])) return null;
  return { owner: m[1], name: m[2] };
}
