import type { BancoEntryLike } from "./calc.ts";
import { nextSlot, SLOTS } from "./slots.ts";

const KIND = ["in", "out", "in", "out"] as const;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export interface PunchEntryInput {
  entry_date: string;
  entrada1: string | null;
  saida1: string | null;
  entrada2: string | null;
  saida2: string | null;
  obs: string;
  pay_minutes: number;
}

export type PlacePunchResult =
  | { ok: true; duplicate: boolean; entry: PunchEntryInput }
  | { ok: false; status: 400 | 409; error: string };

export function normalizeTime(v: unknown): string | null {
  const s = typeof v === "string" ? v.slice(0, 5) : "";
  return TIME.test(s) ? s : null;
}

function blank(
  entry: BancoEntryLike | null | undefined,
  entryDate: string,
): PunchEntryInput {
  return {
    entry_date: entry ? entry.entry_date : entryDate,
    entrada1: entry ? entry.entrada1 : null,
    saida1: entry ? entry.saida1 : null,
    entrada2: entry ? entry.entrada2 : null,
    saida2: entry ? entry.saida2 : null,
    obs: entry ? (entry.obs ?? "") : "",
    pay_minutes: entry ? (entry.pay_minutes ?? 0) : 0,
  };
}

export function placePunch(
  entry: BancoEntryLike | null | undefined,
  input:
    { entry_date: string; time?: unknown; kind?: unknown } | null | undefined,
): PlacePunchResult {
  const kind =
    input && (input.kind === "in" || input.kind === "out") ? input.kind : null;
  if (!kind) return { ok: false, status: 400, error: "Invalid type." };
  const time = normalizeTime(input?.time);
  if (!time) return { ok: false, status: 400, error: "Invalid time." };
  const base = blank(entry, input!.entry_date);
  const same = SLOTS.some((slot, i) => base[slot] === time && KIND[i] === kind);
  if (same) return { ok: true, duplicate: true, entry: base };

  const next = nextSlot(base);
  let target = -1;
  if (next >= 0 && next < 4) {
    if (KIND[next] !== kind) {
      const need = KIND[next] === "in" ? "check-in" : "check-out";
      return {
        ok: false,
        status: 409,
        error: `The next punch on this day has to be a ${need}. Nothing was changed.`,
      };
    }
    target = next;
  } else if (next === 4) {
    return {
      ok: false,
      status: 409,
      error: "This day already has four punches. Nothing was changed.",
    };
  } else {
    target = KIND.findIndex((k, i) => k === kind && base[SLOTS[i]!] == null);
    if (target === -1) {
      const which = kind === "in" ? "check-ins" : "check-outs";
      return {
        ok: false,
        status: 409,
        error: `This day already has two ${which}. Nothing was changed.`,
      };
    }
  }
  base[SLOTS[target]!] = time;
  return { ok: true, duplicate: false, entry: base };
}

export async function applyPunch<T extends BancoEntryLike>(
  slug: string,
  body: { entry_date: string; time?: unknown; kind?: unknown },
  deps: {
    getEntries: (slug: string) => Promise<T[]>;
    upsertEntry: (slug: string, entry: PunchEntryInput) => Promise<T>;
  },
): Promise<
  | { ok: true; duplicate: boolean; entry: T | null }
  | { ok: false; status: 400 | 409; error: string }
> {
  const entries = await deps.getEntries(slug);
  const current = entries.find((e) => e.entry_date === body.entry_date) || null;
  const placed = placePunch(current, body);
  if (!placed.ok) return placed;
  if (placed.duplicate) return { ok: true, duplicate: true, entry: current };
  const entry = await deps.upsertEntry(slug, placed.entry);
  return { ok: true, duplicate: false, entry };
}
