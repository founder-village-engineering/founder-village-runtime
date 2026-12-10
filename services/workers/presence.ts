import { setTimeout as delay } from "node:timers/promises";
import type pg from "pg";
import { secret } from "../../packages/database/index.ts";
import { failure } from "../../packages/observability/index.ts";
import { runFaceClock } from "./presence-clock.ts";
import type { LumaTier } from "./presence-integrations.ts";
import { runLumaGrant, runLumaRevoke } from "./presence-luma.ts";
import {
  latestNightlyDue,
  runPresenceNightly,
} from "./presence-maintenance.ts";
import { runReminders } from "./presence-reminders.ts";

function optionalSecret(name: string) {
  return process.env[name] || process.env[`${name}_FILE`]
    ? secret(name).trim() || undefined
    : undefined;
}

async function drain(
  signal: AbortSignal,
  work: () => Promise<boolean | number>,
) {
  for (let i = 0; i < 5 && !signal.aborted; i++) if (!(await work())) break;
}

export async function presenceWorker(
  db: pg.Pool | undefined,
  signal: AbortSignal,
) {
  if (process.env.PRESENCE_CRON_ENABLED !== "true") return;
  if (!db) throw new Error("missing Presence application database");
  const lumaKey = optionalSecret("PRESENCE_LUMA_API_KEY");
  const clockKey = optionalSecret("BANCO_FACE_KEY");
  const resendKey =
    optionalSecret("AUTH_RESEND_KEY") ?? optionalSecret("RESEND_API_KEY");
  const from = optionalSecret("PRESENCE_MEMBERSHIP_EMAIL_FROM");
  const tiers: Partial<Record<LumaTier, string>> = {};
  for (const tier of ["nomadic", "residence", "fellow"] as const) {
    const token = optionalSecret(`LUMA_TIER_${tier.toUpperCase()}`);
    if (token && /^[^@\s]{1,80}$/.test(token)) tiers[tier] = token;
  }
  const tasks: Record<string, () => Promise<boolean | number>> = {};
  if (clockKey) tasks.face_clock = () => runFaceClock(db, clockKey);
  if (lumaKey && /^\S{1,200}$/.test(lumaKey)) {
    if (Object.keys(tiers).length)
      tasks.luma_grant = () => runLumaGrant(db, lumaKey, tiers);
    tasks.luma_revoke = () => runLumaRevoke(db, lumaKey);
  }
  if (resendKey && from) {
    tasks.reminder_d7 = () => runReminders(db, resendKey, from, "d7");
    tasks.reminder_d1 = () => runReminders(db, resendKey, from, "d1");
  }
  let lastDue: number | undefined;
  while (!signal.aborted) {
    const now = new Date();
    const due = latestNightlyDue(now).getTime();
    if (due !== lastDue) {
      try {
        await runPresenceNightly(db, now);
        lastDue = due;
      } catch {
        failure("presence.nightly_failed");
      }
    }
    await Promise.all(
      Object.entries(tasks).map(async ([kind, work]) => {
        try {
          await drain(signal, work);
        } catch {
          failure(`presence.${kind}_failed`);
        }
      }),
    );
    await delay(15_000, undefined, { signal }).catch(() => {});
  }
}
