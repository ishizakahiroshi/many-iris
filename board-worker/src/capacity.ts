/** A read-only view of a receiver's admission checks for a project. The receiver
 * still owns the atomic reservation and must enforce the reported ceilings.
 * A route hint never grants credentials or permission to start a job.
 */
export type CapacityLookup = (project: string, target: string, request: string) => Promise<unknown>;

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function hasCapacity(input: unknown, project: string, target: string, request: string, now: number): boolean {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return false;
  const s = input as Record<string, unknown>;
  if (s.version !== 1 || s.project !== project || s.target !== target || s.request !== request || !request || !isCount(now)) return false;
  if (!isCount(s.observedAt) || !isCount(s.expiresAt) || s.observedAt > now || s.expiresAt <= now ||
      now - s.observedAt > 900_000 || !isCount(s.cooldownUntil) || s.cooldownUntil > now) return false;
  return typeof s.reservationId === "string" && /^[A-Za-z0-9_-]{16,96}$/.test(s.reservationId) && s.reserved === true &&
    s.authorized === true && s.authenticated === true && s.capable === true &&
    s.accepting === true && s.hardLimitsEnforced === true &&
    isCount(s.slotsRemaining) && s.slotsRemaining > 0 &&
    isCount(s.startsRemainingToday) && s.startsRemainingToday > 0 &&
    isCount(s.quotaRemaining) && isCount(s.quotaRequired) && s.quotaRequired > 0 &&
    s.quotaRequired <= s.quotaRemaining &&
    isCount(s.budgetRemainingMicros) && isCount(s.maxCostMicros) && s.maxCostMicros <= s.budgetRemainingMicros;
}

export async function resourceEligible(read: CapacityLookup | undefined, project: unknown, target: string, request: unknown, clock: () => number): Promise<boolean> {
  if (!read) return true; // A board without the optional binding keeps its existing owner routing.
  if (typeof project !== "string" || !project || typeof request !== "string" || !request) return false;
  try {
    return hasCapacity(await read(project, target, request), project, target, request, clock());
  } catch {
    return false;
  }
}
