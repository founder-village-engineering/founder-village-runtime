import type { BancoEntryLike } from "./calc.ts";
import type { PunchEntryInput } from "./punch.ts";

function filled(value: unknown): boolean {
  return value != null && String(value).trim() !== "";
}

/** Last filled entrada has no saida after it. A day with no entrada is not an open check-in. */
export function clockedIn(
  day: Partial<BancoEntryLike> | null | undefined,
): boolean {
  if (!day) return false;
  if (filled(day.entrada2)) return !filled(day.saida2);
  if (filled(day.entrada1)) return !filled(day.saida1);
  return false;
}

export function nextEntradaSlot(
  day: Partial<BancoEntryLike> | null | undefined,
): "entrada1" | "entrada2" | null {
  if (!day || !filled(day.entrada1)) return "entrada1";
  if (!filled(day.entrada2) && filled(day.saida1)) return "entrada2";
  return null;
}

/** Upsert row for one entrada. Copies every saida and the other entrada. No id. */
export function faceEntradaEntry(
  day: Partial<BancoEntryLike> | null | undefined,
  slot: "entrada1" | "entrada2",
  at: string,
  date: string,
): PunchEntryInput {
  const src = day || {};
  return {
    entry_date: date,
    entrada1: slot === "entrada1" ? at : (src.entrada1 ?? null),
    saida1: src.saida1 ?? null,
    entrada2: slot === "entrada2" ? at : (src.entrada2 ?? null),
    saida2: src.saida2 ?? null,
    obs: src.obs ?? "",
    pay_minutes: src.pay_minutes ?? 0,
  };
}
