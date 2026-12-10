export const PRESENCE_TIME_ZONE = "America/Sao_Paulo";

const DAY_MS = 24 * 60 * 60 * 1000;

const wallClockFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: PRESENCE_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function wallClock(at: number) {
  const parts = wallClockFormat.formatToParts(new Date(at));
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value ?? "0");
  return {
    y: part("year"),
    m: part("month"),
    d: part("day"),
    h: part("hour") % 24,
    min: part("minute"),
    s: part("second"),
  };
}

function offsetAt(at: number): number {
  const w = wallClock(at);
  const wallAsUtc = Date.UTC(w.y, w.m - 1, w.d, w.h, w.min, w.s);
  return wallAsUtc - Math.floor(at / 1000) * 1000;
}

function parseDay(day: string): { y: number; m: number; d: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return null;
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) return null;
  return { y, m, d };
}

function formatDay(y: number, m: number, d: number): string {
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.toISOString().slice(0, 10);
}

/** São Paulo calendar day ("YYYY-MM-DD") of an instant. */
export function spDay(at: number): string {
  const w = wallClock(at);
  return formatDay(w.y, w.m, w.d);
}

/** First instant of a São Paulo calendar day. */
export function spDayStart(day: string): number {
  const parsed = parseDay(day);
  if (!parsed) throw new Error(`Invalid day: ${day}`);
  const midnightAsUtc = Date.UTC(parsed.y, parsed.m - 1, parsed.d);
  const guess = midnightAsUtc - offsetAt(midnightAsUtc);
  const start = midnightAsUtc - offsetAt(guess);
  return spDay(start) === day ? start : guess;
}

export function spAddDays(day: string, days: number): string {
  const parsed = parseDay(day);
  if (!parsed) throw new Error(`Invalid day: ${day}`);
  return formatDay(parsed.y, parsed.m, parsed.d + days);
}

/** First instant after the São Paulo day that contains `at`. */
export function spDayEnd(at: number): number {
  return spDayStart(spAddDays(spDay(at), 1));
}

/** Monday of the São Paulo week that contains `day`. */
export function spWeekStart(day: string): string {
  const parsed = parseDay(day);
  if (!parsed) throw new Error(`Invalid day: ${day}`);
  const weekday = new Date(
    Date.UTC(parsed.y, parsed.m - 1, parsed.d),
  ).getUTCDay();
  return spAddDays(day, -((weekday + 6) % 7));
}

export function spMonthStart(day: string): string {
  if (!parseDay(day)) throw new Error(`Invalid day: ${day}`);
  return `${day.slice(0, 7)}-01`;
}

/** Port of Presence `resolveBound`: a São Paulo day (start, or next day start when `endOfDay`) or an ISO instant. */
export function resolveBound(value: string, endOfDay: boolean): number | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    if (!parseDay(value)) return null;
    return spDayStart(endOfDay ? spAddDays(value, 1) : value);
  }
  const at = new Date(value).getTime();
  return Number.isNaN(at) ? null : at;
}

export { DAY_MS };
