// The PC's list of projects (board.json `repos`), read again on every pass, and the
// owner's requests to add a repository to it (2026-12-05).
//
// The board keeps those requests as cards in the 手元だけ project LOCAL_LIST_PROJECT
// (board-worker/src/store.ts op local_list_add), titled LOCAL_LIST_TITLE + "owner/name".
// The PC's worker (workers/local-claude.mjs) finds or clones the repository and adds
// it here; the picker reads this list on every pass, so it takes the new project's
// work from the next pass without being started again.
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";

export const LOCAL_LIST_PROJECT = "iris-local-list";
export const LOCAL_LIST_TITLE = "手元の管理リストに足す: ";
const TITLE_RE = /^手元の管理リストに足す: ([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9_][A-Za-z0-9._-]{0,99})$/;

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
 * The projects to read this pass: board.json's repos and the list requests. When board.json
 * cannot be read, the list the picker was started with (PICKER_PROJECTS), so a half-written
 * file never turns the picker into one that reads every project.
 */
export function projectsNow(boardPath, fallback, read = (p) => readFileSync(p, "utf8")) {
  let names;
  try { names = repoProjects(JSON.parse(read(boardPath))); } catch { names = [...fallback]; }
  // Never an empty list: that would read every project. With nothing listed, only the list requests.
  return [...names.filter((n) => n !== LOCAL_LIST_PROJECT), LOCAL_LIST_PROJECT];
}

/** The repository an "add to the list" title names, or null when it is not exactly that form. */
export function listRepo(title) {
  const m = TITLE_RE.exec(String(title ?? ""));
  if (!m || m[2] === "." || m[2] === ".." || /\.git$/i.test(m[2])) return null;
  return { owner: m[1], name: m[2] };
}
