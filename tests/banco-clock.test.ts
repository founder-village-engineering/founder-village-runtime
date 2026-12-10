import assert from "node:assert/strict";
import { test } from "node:test";
import { planClock } from "../services/api/banco/clock.ts";

test("an overnight shift must be closed before starting a new shift", () => {
  const entries = [
    {
      entry_date: "2026-06-01",
      entrada1: "22:00",
      saida1: null,
      entrada2: null,
      saida2: null,
    },
  ];
  const now = { date: "2026-06-02", time: "01:00", minutes: 60 };
  assert.deepEqual(planClock(entries, "in", now), {
    ok: false,
    status: 409,
    error: "You are already clocked in.",
  });
  const result = planClock(entries, "out", now);
  assert.ok(result.ok);
  assert.equal(result.entry.entry_date, "2026-06-01");
  assert.equal(result.entry.saida1, "01:00");
  assert.equal(
    planClock(entries, "in", { ...now, time: "17:00", minutes: 1020 }).ok,
    true,
  );
});
