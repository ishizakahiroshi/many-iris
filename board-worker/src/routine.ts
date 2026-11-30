// 繰り返す仕事 (docs/local/plan_iris-routine-bot.md C2): a piece of work the
// owner reserves for chosen weekdays at one time of day, in Japan time. This
// file is the schedule arithmetic only. The store keeps the reservations and,
// on each cron tick, makes the run that is due (Store.runRoutines).
//
// Japan has no daylight saving time, so a fixed +9 hours is exact.
import { invalid, onlyKeys } from "./rules";

export const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAY_NAMES = ["日", "月", "火", "水", "木", "金", "土"] as const;

/** `days`: bit d set = weekday d (0 Sunday … 6 Saturday) in Japan. `minute`: minutes after midnight in Japan. */
export interface Repeat { days: number; minute: number }

/** The owner's choice from the page: {days: [0..6, …], time: "HH:MM"} in Japan time. */
export function parseRepeat(value: unknown): Repeat {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw invalid("repeat must be {days, time}");
  const obj = value as Record<string, unknown>;
  onlyKeys(obj, ["days", "time"]);
  const days = obj.days;
  if (!Array.isArray(days) || days.length === 0 || days.length > 7 || new Set(days).size !== days.length ||
      !days.every((d) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6))
    throw invalid("repeat.days must be distinct weekdays from 0 (Sunday) to 6 (Saturday), at least one");
  const time = typeof obj.time === "string" ? /^([01]\d|2[0-3]):([0-5]\d)$/.exec(obj.time) : null;
  if (time === null) throw invalid("repeat.time must be HH:MM in Japan time");
  return { days: (days as number[]).reduce((mask, d) => mask | (1 << d), 0), minute: Number(time[1]) * 60 + Number(time[2]) };
}

/** Japan's midnight of the day `at` falls on (as epoch ms) and that day's weekday. */
function japanDay(at: number): { midnight: number; weekday: number } {
  const local = Math.floor((at + JST_OFFSET_MS) / DAY_MS) * DAY_MS;
  return { midnight: local - JST_OFFSET_MS, weekday: new Date(local).getUTCDay() };
}
const has = (repeat: Repeat, weekday: number) => ((repeat.days >> weekday) & 1) === 1;

/** The latest scheduled time at or before `now`, or null when the repeat names no weekday. */
export function latestSlot(repeat: Repeat, now: number): number | null {
  const today = japanDay(now);
  for (let back = 0; back <= 7; back++) {
    const slot = today.midnight - back * DAY_MS + repeat.minute * 60000;
    if (has(repeat, (today.weekday - back + 7) % 7) && slot <= now) return slot;
  }
  return null;
}

/** The first scheduled time after `now`, or null when the repeat names no weekday. */
export function nextSlot(repeat: Repeat, now: number): number | null {
  const today = japanDay(now);
  for (let ahead = 0; ahead <= 7; ahead++) {
    const slot = today.midnight + ahead * DAY_MS + repeat.minute * 60000;
    if (has(repeat, (today.weekday + ahead) % 7) && slot > now) return slot;
  }
  return null;
}

/** "12/7(月) 9:00", Japan time: the run's name in its title and in the notes. */
export function slotLabel(slot: number): string {
  const local = new Date(slot + JST_OFFSET_MS);
  return `${local.getUTCMonth() + 1}/${local.getUTCDate()}(${WEEKDAY_NAMES[local.getUTCDay()]}) ` +
    `${local.getUTCHours()}:${String(local.getUTCMinutes()).padStart(2, "0")}`;
}

/** The slot's day in Japan as YYYYMMDD, for the run's item id. */
export function slotDay(slot: number): string {
  return new Date(slot + JST_OFFSET_MS).toISOString().slice(0, 10).replace(/-/g, "");
}

/** The repeat as the page shows and sends it: weekdays 0–6 and "HH:MM". */
export function repeatView(repeat: Repeat): { days: number[]; time: string } {
  const days = [0, 1, 2, 3, 4, 5, 6].filter((d) => has(repeat, d));
  const time = `${String(Math.floor(repeat.minute / 60)).padStart(2, "0")}:${String(repeat.minute % 60).padStart(2, "0")}`;
  return { days, time };
}
