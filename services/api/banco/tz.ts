export const TZ = "America/Sao_Paulo";

export interface TzNow {
  date: string;
  time: string;
  minutes: number;
}

export function nowInTz(d: Date = new Date()): TzNow {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(d);
  const g = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  const hh = g("hour") === "24" ? "00" : g("hour");
  const mm = g("minute");
  return {
    date: `${g("year")}-${g("month")}-${g("day")}`,
    time: `${hh}:${mm}`,
    minutes: Number(hh) * 60 + Number(mm),
  };
}
