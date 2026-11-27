import { HANDOFF_TARGETS, validActor, validItemId } from "./rules";

export interface ConfiguredHandoff {
  actor: string;
  project: string;
  item_id: string;
  created_at: number;
  to: string;
  expires_at: number;
}

/** An optional operator binding for one previously untouched card. */
export function configuredHandoff(raw: string | undefined, actor: string): ConfiguredHandoff | null {
  if (!raw) return null;
  try {
    const g = JSON.parse(raw);
    if (!g || g.actor !== actor || !validActor(actor) ||
        typeof g.project !== "string" || !g.project.length || g.project.length > 80 ||
        typeof g.item_id !== "string" || !validItemId(g.item_id) ||
        !Number.isSafeInteger(g.created_at) || g.created_at <= 0 ||
        !HANDOFF_TARGETS.includes(g.to) || !Number.isSafeInteger(g.expires_at) ||
        g.expires_at <= Date.now()) return null;
    return g;
  } catch {
    return null;
  }
}
