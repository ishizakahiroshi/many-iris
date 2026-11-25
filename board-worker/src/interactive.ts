import { authenticate, parseKeys } from "./keys";
import { isInteractiveTarget } from "./route";
import { validLine } from "./rules";

/** A separate operator binding. These keys have no access to general board tools. */
export function interactiveConfig(raw: string | undefined) {
  if (!raw || raw.length > 65536) return null;
  try {
    const doc = JSON.parse(raw);
    if (doc?.schema_version !== 1 || typeof doc.project !== "string" || !validLine(doc.project, 80, false) ||
        doc.project !== doc.project.trim() ||
        !Array.isArray(doc.writers) || !doc.writers.length ||
        !doc.writers.every((w: { actor?: unknown; policy?: unknown }) => w && isInteractiveTarget(w.actor) && w.policy === "restricted"))
      return null;
    const registry = JSON.stringify({ schema_version: 1, writers: doc.writers });
    const keys = parseKeys(registry);
    return keys && { project: doc.project as string, registry, enabled: keys.filter(k => k.enabled).map(k => k.actor) };
  } catch { return null; }
}

export async function interactivePrincipal(raw: string | undefined, token: string) {
  const config = interactiveConfig(raw);
  if (!config) return null;
  const key = await authenticate(config.registry, token);
  return key.ok ? key.actor : null;
}
