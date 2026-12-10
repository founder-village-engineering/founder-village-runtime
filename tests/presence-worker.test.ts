import assert from "node:assert/strict";
import test from "node:test";
import { clockResult } from "../services/workers/presence-clock.ts";
import { latestNightlyDue } from "../services/workers/presence-maintenance.ts";
import { presenceWorker } from "../services/workers/presence.ts";

test("Presence maintenance slots are anchored at 01:00 UTC", () => {
  for (const [now, expected] of [
    ["2026-02-01T00:59:59.999Z", "2026-01-31T01:00:00.000Z"],
    ["2026-02-01T01:00:00.000Z", "2026-02-01T01:00:00.000Z"],
    ["2026-02-01T23:59:59.999Z", "2026-02-01T01:00:00.000Z"],
  ] as const)
    assert.equal(latestNightlyDue(new Date(now)).toISOString(), expected);
});

test("Presence jobs do not require a database when disabled", async () => {
  const previous = process.env.PRESENCE_CRON_ENABLED;
  process.env.PRESENCE_CRON_ENABLED = "false";
  try {
    await presenceWorker(undefined, new AbortController().signal);
  } finally {
    if (previous === undefined) delete process.env.PRESENCE_CRON_ENABLED;
    else process.env.PRESENCE_CRON_ENABLED = previous;
  }
});

test("Banco clock response classification preserves retry semantics", () => {
  assert.deepEqual(clockResult(201), ["ok", null]);
  assert.deepEqual(clockResult(409), ["duplicate", null]);
  assert.deepEqual(clockResult(403), ["failed_auth", "hub_403"]);
  assert.deepEqual(clockResult(422), ["failed_request", "hub_422"]);
  assert.deepEqual(clockResult(429), ["pending", "hub_429"]);
  assert.deepEqual(clockResult(503), ["pending", "hub_5xx"]);
  assert.deepEqual(clockResult(), ["pending", "network"]);
});
