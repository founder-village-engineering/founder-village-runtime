import assert from "node:assert/strict";
import { test } from "node:test";
import { workedMinutes } from "../services/api/banco/calc.ts";

test("credits a second shift ending overnight within the first shift's clock-time range", () => {
  assert.deepEqual(
    workedMinutes({
      entrada1: "08:00",
      saida1: "12:00",
      entrada2: "22:00",
      saida2: "09:00",
    }),
    { minutes: 15 * 60, open: false, inconsistent: false, issues: [] },
  );
});
