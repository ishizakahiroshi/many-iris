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
export function configuredHandoff(raw: string | undefined, actor: string, now = Date.now()): ConfiguredHandoff | null {
  if (!raw) return null;
  try {
    const g = JSON.parse(raw);
    if (!g || g.actor !== actor || !validActor(actor) ||
        typeof g.project !== "string" || !g.project.length || g.project.length > 80 ||
        typeof g.item_id !== "string" || !validItemId(g.item_id) ||
        !Number.isSafeInteger(g.created_at) || g.created_at <= 0 ||
        !HANDOFF_TARGETS.includes(g.to) || !Number.isSafeInteger(g.expires_at) ||
        g.expires_at <= now) return null;
    return g;
  } catch {
    return null;
  }
}

/** A separate bearer credential, bound by the owner to one version of one card.
 * Its read deadline may outlive its send deadline so a lost reply can be reconciled. */
export function singleSenderGrant(raw: string | undefined) {
  if (!raw || raw.length > 4096) return null;
  try {
    const value = JSON.parse(raw);
    const grant = configuredHandoff(raw, value.actor, 0);
    if (!grant || !/^sender-[a-z0-9-]+$/.test(grant.actor) ||
        !Number.isSafeInteger(value.revision) || value.revision < 1 ||
        !Number.isSafeInteger(value.read_until) || value.read_until < grant.expires_at ||
        value.read_until <= Date.now() || typeof value.token_sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(value.token_sha256)) return null;
    return { ...grant, revision: Number(value.revision), token_sha256: String(value.token_sha256) };
  } catch { return null; }
}
