import {
  OVERNIGHT_MAX_MINUTES,
  type PunchSlot,
  type PunchSlots,
} from "./slots.ts";

export interface BancoEntryLike extends PunchSlots {
  id?: string;
  entry_date: string;
  obs?: string;
  pay_minutes?: number;
}

export interface WorkedMinutesResult {
  minutes: number | null;
  open: boolean;
  inconsistent: boolean;
  issues: string[];
}

export interface ComputedDayRow<T extends BancoEntryLike = BancoEntryLike> {
  date: string;
  weekday: number;
  entry: T | null;
  worked: number | null;
  delta: number | null;
  balance: number | null;
  pay: number;
  holiday: boolean;
  weekend: boolean;
  target: number;
  open: boolean;
  inconsistent: boolean;
  issues: string[];
  counted: boolean;
  pending: boolean;
  future: boolean;
}

export interface ComputedWeek {
  start: string;
  end: string;
  worked: number;
  delta: number;
  pay: number;
  balance: number;
}

export interface ComputedMonth {
  month: string;
  worked: number;
  delta: number;
  pay: number;
}

export interface ComputeResult<T extends BancoEntryLike = BancoEntryLike> {
  rows: ComputedDayRow<T>[];
  balance: number;
  totalPay: number;
  weeks: ComputedWeek[];
  months: ComputedMonth[];
  openDays: string[];
  inconsistentDays: string[];
}

function pad2(n: number | string): string {
  return String(n).padStart(2, "0");
}

function validYMD(
  y: number | string,
  mo: number | string,
  d: number | string,
): string | null {
  const yi = Number(y);
  const mi = Number(mo);
  const di = Number(d);
  if (mi < 1 || mi > 12 || di < 1 || di > 31) return null;
  const dt = new Date(Date.UTC(yi, mi - 1, di));
  if (
    dt.getUTCFullYear() !== yi ||
    dt.getUTCMonth() !== mi - 1 ||
    dt.getUTCDate() !== di
  ) {
    return null;
  }
  return `${y}-${pad2(mi)}-${pad2(di)}`;
}

export function normalizeEntryDate(v: unknown): string | null {
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    return validYMD(v.getUTCFullYear(), v.getUTCMonth() + 1, v.getUTCDate());
  }
  if (typeof v !== "string") return null;
  const s = v.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/.exec(s);
  if (m) return validYMD(m[1]!, m[2]!, m[3]!);
  m = /^(\d{4})[/.](\d{2})[/.](\d{2})$/.exec(s);
  if (m) return validYMD(m[1]!, m[2]!, m[3]!);
  m = /^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{4})$/.exec(s);
  if (m) return validYMD(m[3]!, m[2]!, m[1]!);
  return null;
}

export function toMin(t: string | null | undefined): number | null {
  if (!t) return null;
  const m = /^(\d{1,2}):(\d{2})/.exec(t);
  if (!m) return null;
  const h = Number(m[1]);
  const mm = Number(m[2]);
  if (h > 23 || mm > 59) return null;
  return h * 60 + mm;
}

export function isHolidayObs(obs: string | null | undefined): boolean {
  const s = (obs ?? "").trim().toLowerCase();
  return /^(feriado|holiday)\b/.test(s);
}

export function dateToDow(date: string): number {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.toISOString().slice(0, 10);
}

export function mondayOf(date: string): string {
  const dow = dateToDow(date);
  return addDays(date, -((dow + 6) % 7));
}

export const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

const PUNCH_SLOTS: ReadonlyArray<[PunchSlot, "in" | "out"]> = [
  ["entrada1", "in"],
  ["saida1", "out"],
  ["entrada2", "in"],
  ["saida2", "out"],
];

interface OrderedPunch {
  slot: PunchSlot;
  kind: "in" | "out";
  minutes: number;
  overnight?: boolean;
}

function punchesOf(e: Partial<PunchSlots> | null | undefined): OrderedPunch[] {
  const list: OrderedPunch[] = [];
  if (!e) return list;
  for (const [slot, kind] of PUNCH_SLOTS) {
    const minutes = toMin(e[slot]);
    if (minutes === null) continue;
    list.push({ slot, kind, minutes });
  }
  return list;
}

function orderPunches(punches: OrderedPunch[]): OrderedPunch[] {
  const [firstIn, firstOut, secondIn, secondOut] = punches;
  if (
    firstIn &&
    firstOut &&
    secondIn &&
    secondOut &&
    firstIn.minutes <= firstOut.minutes &&
    firstOut.minutes <= secondIn.minutes &&
    secondOut.minutes < secondIn.minutes &&
    1440 - secondIn.minutes + secondOut.minutes <= OVERNIGHT_MAX_MINUTES
  ) {
    return [
      firstIn,
      firstOut,
      secondIn,
      { ...secondOut, minutes: secondOut.minutes + 1440, overnight: true },
    ];
  }
  const sorted = [...punches].sort((a, b) => {
    if (a.minutes !== b.minutes) return a.minutes - b.minutes;
    if (a.kind !== b.kind) return a.kind === "in" ? -1 : 1;
    return a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : 0;
  });
  if (
    sorted.length >= 2 &&
    sorted[0]!.kind === "out" &&
    sorted[sorted.length - 1]!.kind === "in"
  ) {
    const elapsed =
      1440 - sorted[sorted.length - 1]!.minutes + sorted[0]!.minutes;
    if (elapsed > 0 && elapsed <= OVERNIGHT_MAX_MINUTES) {
      const first = sorted[0]!;
      return [
        ...sorted.slice(1),
        { ...first, minutes: first.minutes + 1440, overnight: true },
      ];
    }
  }
  return sorted;
}

export function workedMinutes(
  e: Partial<PunchSlots> | null | undefined,
): WorkedMinutesResult {
  const ordered = orderPunches(punchesOf(e));
  if (ordered.length === 0) {
    return { minutes: null, open: false, inconsistent: false, issues: [] };
  }
  const issues: string[] = [];
  let total = 0;
  let openAt: number | null = null;
  for (const p of ordered) {
    if (p.kind === "in") {
      if (openAt !== null) issues.push("Check-in while already checked in");
      else openAt = p.minutes;
    } else if (openAt === null) {
      issues.push("Check-out without a check-in");
    } else {
      if (issues.length === 0) total += p.minutes - openAt;
      openAt = null;
    }
  }
  if (issues.length) {
    return {
      minutes: null,
      open: false,
      inconsistent: true,
      issues: [...new Set(issues)],
    };
  }
  return {
    minutes: total,
    open: openAt !== null,
    inconsistent: false,
    issues: [],
  };
}

export function compute<T extends BancoEntryLike>(opts: {
  entries: T[];
  targetMinutes: number;
  startDate: string;
  today: string;
}): ComputeResult<T> {
  const { entries, targetMinutes, today } = opts;
  const byDate = new Map(entries.map((e) => [e.entry_date, e]));
  const sortedDates = [...byDate.keys()].sort();
  let start = opts.startDate;
  const first = sortedDates.at(0);
  if (first && first < start) start = first;
  let end = today;
  const last = sortedDates.at(-1);
  if (last && last > end) end = last;
  const rows: ComputedDayRow<T>[] = [];
  let bal = 0;
  let balanceToday = 0;
  for (let d = start; d <= end; d = addDays(d, 1)) {
    const entry = byDate.get(d) ?? null;
    const weekday = dateToDow(d);
    const weekend = weekday === 0 || weekday === 6;
    const holiday = isHolidayObs(entry?.obs);
    const target = weekend || holiday ? 0 : targetMinutes;
    const w = entry
      ? workedMinutes(entry)
      : { minutes: null, open: false, inconsistent: false, issues: [] };
    const future = d > today;
    const isToday = d === today;
    const hasClosed = w.minutes !== null && !w.open && !w.inconsistent;
    let counted = !future;
    let pending = false;
    if (w.open || w.inconsistent) counted = false;
    if (isToday && !hasClosed) {
      counted = false;
      pending = !w.open && !w.inconsistent;
    }
    if (future) counted = false;
    const worked = counted && hasClosed ? w.minutes : null;
    const delta = counted ? (worked ?? 0) - target : null;
    if (delta !== null) bal += delta;
    if (d <= today) balanceToday = bal;
    rows.push({
      date: d,
      weekday,
      entry,
      worked,
      delta,
      balance: future ? null : bal,
      pay: entry?.pay_minutes ?? 0,
      holiday,
      weekend,
      target,
      open: w.open,
      inconsistent: !!w.inconsistent,
      issues: w.issues || [],
      counted,
      pending,
      future,
    });
  }
  const weekMap = new Map<string, ComputedWeek>();
  const monthMap = new Map<string, ComputedMonth>();
  for (const r of rows) {
    if (r.future) continue;
    const ws = mondayOf(r.date);
    const wk = weekMap.get(ws) ?? {
      start: ws,
      end: addDays(ws, 6),
      worked: 0,
      delta: 0,
      pay: 0,
      balance: 0,
    };
    wk.worked += r.worked ?? 0;
    wk.delta += r.delta ?? 0;
    wk.pay += r.pay;
    weekMap.set(ws, wk);
    const mk = r.date.slice(0, 7);
    const mo = monthMap.get(mk) ?? { month: mk, worked: 0, delta: 0, pay: 0 };
    mo.worked += r.worked ?? 0;
    mo.delta += r.delta ?? 0;
    mo.pay += r.pay;
    monthMap.set(mk, mo);
  }
  const weeks = [...weekMap.values()].sort((a, b) =>
    a.start < b.start ? -1 : 1,
  );
  let acc = 0;
  for (const w of weeks) {
    acc += w.delta;
    w.balance = acc;
  }
  const months = [...monthMap.values()].sort((a, b) =>
    a.month < b.month ? -1 : 1,
  );
  const totalPay = rows.reduce((s, r) => s + (r.future ? 0 : r.pay), 0);
  return {
    rows,
    balance: balanceToday,
    totalPay,
    weeks,
    months,
    openDays: rows.filter((r) => r.open && !r.future).map((r) => r.date),
    inconsistentDays: rows
      .filter((r) => r.inconsistent && !r.future)
      .map((r) => r.date),
  };
}

export function fmtHM(
  min: number | null | undefined,
  opts?: { plus?: boolean },
): string {
  if (min === null || min === undefined) return "";
  const sign = min < 0 ? "-" : opts?.plus && min > 0 ? "+" : "";
  const a = Math.abs(Math.round(min));
  return `${sign}${Math.floor(a / 60)}:${String(a % 60).padStart(2, "0")}`;
}

export function parseHM(s: string): number | null {
  const t = s.trim().toLowerCase().replace(",", ".");
  if (!t) return 0;
  let m = /^(\d+):([0-5]?\d)$/.exec(t);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  m = /^(\d+)h(?:\s*([0-5]?\d)m?)?$/.exec(t);
  if (m) return Number(m[1]) * 60 + Number(m[2] ?? 0);
  m = /^(\d+)m$/.exec(t);
  if (m) return Number(m[1]);
  m = /^(\d+(?:\.\d+)?)$/.exec(t);
  if (m) return Math.round(Number(m[1]) * 60);
  return null;
}

export function fmtDateBR(date: string): string {
  const [y, m, d] = date.split("-");
  return `${d}/${m}/${y}`;
}

export function fmtDateShort(date: string): string {
  const [, m, d] = date.split("-");
  return `${d}/${m}`;
}
