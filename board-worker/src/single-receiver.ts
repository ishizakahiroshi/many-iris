import { validItemId, validLine } from "./rules";

// This principal deliberately is not in HANDOFF_TARGETS or the automatic routing order.
export const RECEIVER_ACTOR = "task-receiver";
export const RECEIVER_PREFIX = "iris-receiver-";

export interface ReceiverGrant {
  actor: typeof RECEIVER_ACTOR;
  project: string;
  item_id: string;
  created_at: number;
  revision: number;
  repositories: string[];
  not_before: number;
  expires_at: number;
  token_sha256: string;
}

const fields = "actor created_at expires_at item_id not_before project repositories revision token_sha256".split(" ");
const repo = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9_.-]{1,100}$/i;

export function receiverGrant(raw: string | undefined, now = Date.now()): ReceiverGrant | null {
  if (!raw || raw.length > 4096) return null;
  try {
    const g = JSON.parse(raw);
    if (!g || Object.keys(g).sort().join(" ") !== fields.join(" ") || g.actor !== RECEIVER_ACTOR ||
        typeof g.item_id !== "string" || !validItemId(g.item_id) ||
        typeof g.project !== "string" || !validLine(g.project, 80, false) ||
        ![g.created_at, g.revision, g.not_before, g.expires_at].every(n => Number.isSafeInteger(n) && n > 0) ||
        g.not_before > now || now >= g.expires_at || g.expires_at - g.not_before > 86400000 ||
        !Array.isArray(g.repositories) || g.repositories.length < 1 || g.repositories.length > 2 ||
        !g.repositories.every((r: unknown) => typeof r === "string" && repo.test(r) && !/\/(?:\.|\.\.)$/.test(r)) ||
        typeof g.token_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(g.token_sha256)) return null;
    const repositories: string[] = g.repositories.map((s: string) => s.toLowerCase());
    return new Set(repositories).size === repositories.length ? { ...g, repositories } : null;
  } catch { return null; }
}

export function matchesRepository(project: string, source: unknown, repositories: string[]): boolean {
  const name = project.trim().toLowerCase();
  if (repositories.some(r => r === name || r.split("/")[1] === name)) return true;
  if (typeof source !== "string") return false;
  try {
    const url = new URL(source);
    if (url.protocol !== "https:" || url.hostname !== "github.com") return false;
    const [, owner, slug] = url.pathname.toLowerCase().split("/");
    if (!slug) return false;
    const full = (decodeURIComponent(owner) + "/" + decodeURIComponent(slug)).toLowerCase();
    return repositories.includes(full) || repositories.includes(full.replace(/\.git$/, ""));
  } catch { return false; }
}
