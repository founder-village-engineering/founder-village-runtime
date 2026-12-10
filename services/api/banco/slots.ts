export const SLOTS = ["entrada1", "saida1", "entrada2", "saida2"] as const;
export type PunchSlot = (typeof SLOTS)[number];

export interface PunchSlots {
  entrada1: string | null;
  saida1: string | null;
  entrada2: string | null;
  saida2: string | null;
}

// A clock-out may close yesterday's open shift only while this much time has passed.
export const OVERNIGHT_MAX_MINUTES = 18 * 60;

export function overnightElapsed(lastInMin: number, nowMin: number): number {
  return 1440 - lastInMin + nowMin;
}

export function overnightTooOld(lastInMin: number, nowMin: number): boolean {
  return overnightElapsed(lastInMin, nowMin) > OVERNIGHT_MAX_MINUTES;
}

// Index of the next free slot if the day is filled strictly in order, else -1.
export function nextSlot(e: Partial<PunchSlots> | null | undefined): number {
  if (!e) return 0;
  const filled = SLOTS.map((k) => e[k] != null);
  let i = 0;
  while (i < 4 && filled[i]) i++;
  for (let j = i; j < 4; j++) if (filled[j]) return -1;
  return i;
}
