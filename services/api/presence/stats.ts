import {
  PRESENCE_TIME_ZONE,
  spAddDays,
  spDay,
  spMonthStart,
  spWeekStart,
} from "./time.ts";

const iso = (at: number | null) =>
  at === null ? null : new Date(at).toISOString();

export type Group = "day" | "week" | "month";
type Visits = {
  name: string;
  visits: number;
  last: number | null;
  days: Set<string>;
  denied: number;
};
type Period = {
  people: Map<string, { person_id: string; name: string; visits: number }>;
  denied: number;
  visits: number;
};
const ranked = (
  a: { visits: number; name: string; person_id: string },
  b: typeof a,
) =>
  b.visits - a.visits ||
  a.name.localeCompare(b.name) ||
  a.person_id.localeCompare(b.person_id);

export function statsAccumulator(group: Group, type: string) {
  const periods = new Map<string, Period>();
  const people = new Map<string, Visits>();
  const days = new Set<string>();
  let visits = 0,
    distinctPeople = 0,
    denied = 0;
  const key = (day: string) =>
    group === "month"
      ? spMonthStart(day)
      : group === "week"
        ? spWeekStart(day)
        : day;
  return {
    add(at: number, eventType: string, id: string, name: string) {
      const day = spDay(at);
      const period = key(day);
      const bucket = periods.get(period) ?? {
        people: new Map(),
        visits: 0,
        denied: 0,
      };
      periods.set(period, bucket);
      const totals = people.get(id) ?? {
        name,
        visits: 0,
        last: null,
        days: new Set(),
        denied: 0,
      };
      people.set(id, totals);
      if (eventType === "denied") {
        bucket.denied++;
        totals.denied++;
        denied++;
      }
      if (eventType === type) {
        const entry = bucket.people.get(id) ?? {
          person_id: id,
          name,
          visits: 0,
        };
        entry.visits++;
        bucket.people.set(id, entry);
        bucket.visits++;
        days.add(day);
        visits++;
        if (!totals.visits) distinctPeople++;
        totals.visits++;
        totals.days.add(day);
        totals.last = Math.max(totals.last ?? at, at);
      }
    },
    result(
      area: string | null,
      from: string,
      to: string,
      start: number,
      end: number,
      personPage: number,
    ) {
      const series = [];
      if (start < end) {
        const last = key(spDay(end - 1));
        for (let day = key(spDay(start)); day <= last;) {
          const bucket = periods.get(day);
          const rankedPeople = bucket
            ? [...bucket.people.values()].sort(ranked).slice(0, 8)
            : [];
          series.push({
            period: day,
            visits: bucket?.visits ?? 0,
            distinct_people: bucket?.people.size ?? 0,
            denied: bucket?.denied ?? 0,
            people: rankedPeople,
          });
          day =
            group === "month"
              ? spMonthStart(spAddDays(day, 32))
              : spAddDays(day, group === "week" ? 7 : 1);
        }
      }
      const pageSize = 50;
      const offset = (personPage - 1) * pageSize;
      const perPerson = [...people]
        .map(([id, row]) => ({
          person_id: id,
          name: row.name,
          visits: row.visits,
          days_present: row.days.size,
          last_visit: iso(row.last),
          denied: row.denied,
        }))
        .sort(ranked)
        .slice(offset, offset + pageSize);
      return {
        timezone: PRESENCE_TIME_ZONE,
        week_starts: "monday",
        group,
        type,
        area,
        from,
        to,
        totals: {
          visits,
          distinct_people: distinctPeople,
          days_with_visits: days.size,
          denied,
        },
        periods: series,
        per_person: perPerson,
        per_person_total: people.size,
        person_page: personPage,
        person_page_size: pageSize,
      };
    },
  };
}
