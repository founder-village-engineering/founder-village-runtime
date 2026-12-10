import { addDays, toMin, type BancoEntryLike } from "./calc.ts";
import type { PunchEntryInput } from "./punch.ts";
import { nextSlot, overnightTooOld, SLOTS } from "./slots.ts";
import type { TzNow } from "./tz.ts";

export type ClockAction = "in" | "out";

export type PlanClockResult =
  | { ok: true; entry: PunchEntryInput; time: string; action: ClockAction }
  | { ok: false; status: 409; error: string };

/** Pure clock in/out rule set shared by admin panel and bot API. */
export function planClock(
  entries: BancoEntryLike[],
  action: ClockAction,
  now: TzNow,
  note?: string,
): PlanClockResult {
  const byDate = new Map(entries.map((e) => [e.entry_date, e]));
  const today = byDate.get(now.date);
  const yesterday = byDate.get(addDays(now.date, -1));
  const yesterdaySlot = nextSlot(yesterday);
  const yesterdayOpen =
    yesterday && yesterdaySlot > 0 && yesterdaySlot % 2 === 1;
  const yesterdayTooOld =
    yesterdayOpen &&
    overnightTooOld(
      toMin(yesterday[SLOTS[yesterdaySlot - 1]!]) ?? 0,
      now.minutes,
    );

  let target: BancoEntryLike | undefined;
  let slot: number;
  if (action === "in") {
    if (yesterdayOpen && !yesterdayTooOld)
      return { ok: false, status: 409, error: "You are already clocked in." };
    target = today;
    slot = nextSlot(target);
    if (slot === 4) {
      return {
        ok: false,
        status: 409,
        error: "Today already has two complete shifts. Edit the day instead.",
      };
    }
    if (slot === -1 || slot % 2 !== 0) {
      return {
        ok: false,
        status: 409,
        error:
          slot === -1
            ? "Today's entry has gaps. Edit the day instead."
            : "You are already clocked in.",
      };
    }
  } else {
    const ts = nextSlot(today);
    if (today && ts > 0 && ts % 2 === 1) {
      target = today;
      slot = ts;
    } else if (yesterdayOpen) {
      if (yesterdayTooOld) {
        return {
          ok: false,
          status: 409,
          error:
            "No open shift found (yesterday's shift is too old). Edit the day instead.",
        };
      }
      target = yesterday;
      slot = yesterdaySlot;
    } else {
      return { ok: false, status: 409, error: "You are not clocked in." };
    }
  }

  const base: PunchEntryInput = target
    ? {
        entry_date: target.entry_date,
        entrada1: target.entrada1,
        saida1: target.saida1,
        entrada2: target.entrada2,
        saida2: target.saida2,
        obs: target.obs ?? "",
        pay_minutes: target.pay_minutes ?? 0,
      }
    : {
        entry_date: now.date,
        entrada1: null,
        saida1: null,
        entrada2: null,
        saida2: null,
        obs: "",
        pay_minutes: 0,
      };
  base[SLOTS[slot]!] = now.time;
  if (note) base.obs = base.obs ? `${base.obs} | ${note}` : note;
  return { ok: true, entry: base, time: now.time, action };
}

export function hasOpenShift(entries: BancoEntryLike[], now: TzNow): boolean {
  const byDate = new Map(entries.map((e) => [e.entry_date, e]));
  const isOpen = (e: BancoEntryLike | undefined) =>
    !!e &&
    SLOTS.some(
      (k, i) =>
        i % 2 === 0 &&
        e[k] !== null &&
        e[SLOTS[i + 1]!] === null &&
        SLOTS.slice(i + 2).every((x) => e[x] === null),
    );
  const today = byDate.get(now.date);
  if (isOpen(today)) return true;
  const yesterday = byDate.get(addDays(now.date, -1));
  if (isOpen(yesterday) && yesterday) {
    const lastIn =
      SLOTS.map((k) => yesterday[k])
        .filter((v): v is string => v !== null)
        .pop() ?? null;
    return !overnightTooOld(toMin(lastIn) ?? 0, now.minutes);
  }
  return false;
}
