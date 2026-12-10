import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { secret } from "../../../packages/database/index.ts";
import { registerDoorSync } from "./door.ts";
import { recordHausAccess, registerHausIngress } from "./haus.ts";
import { registerHouse } from "./house.ts";
import { registerOnboarding } from "./onboarding.ts";
import { presenceStripeStore, registerPresenceStripe } from "./stripe.ts";
import { presenceWelcomeSender, registerVisit, submitVisit } from "./visit.ts";

function optionalSecret(name: string) {
  return process.env[name] || process.env[`${name}_FILE`] ? secret(name) : "";
}

function faceClockStaff(raw: string) {
  if (!raw) return new Map<string, string>();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const entries = Object.entries(parsed);
      if (
        entries.every(
          ([face, slug]) =>
            face.length > 0 &&
            face.length <= 60 &&
            typeof slug === "string" &&
            /^[a-z0-9_-]{1,60}$/.test(slug),
        )
      )
        return new Map<string, string>(entries);
    }
  } catch {}
  throw new Error("invalid Presence face-clock staff mapping");
}

export function registerPresenceRoutes(app: FastifyInstance, db: pg.Pool) {
  const origin = new URL(
    process.env.PRESENCE_ORIGIN ?? "https://foundervillage.xyz",
  );
  if (
    origin.protocol !== "https:" ||
    origin.origin !== origin.href.slice(0, -1)
  )
    throw new Error("PRESENCE_ORIGIN must be one HTTPS origin");
  const onboardingOrigin = new URL(
    process.env.PRESENCE_ONBOARDING_ORIGIN ?? origin.origin,
  );
  const allowLocalHttp =
    process.env.FV_ENV === "local" &&
    onboardingOrigin.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(onboardingOrigin.hostname);
  if (
    (onboardingOrigin.protocol !== "https:" && !allowLocalHttp) ||
    onboardingOrigin.origin !== onboardingOrigin.href.slice(0, -1)
  )
    throw new Error("PRESENCE_ONBOARDING_ORIGIN must be one HTTPS origin");
  const sessionKey = optionalSecret("PRESENCE_SESSION_SECRET");
  const mailKey = optionalSecret("RESEND_API_KEY");
  const clockStaff = faceClockStaff(
    optionalSecret("PRESENCE_FACE_CLOCK_STAFF"),
  );
  registerHouse(app, db, {
    key: optionalSecret("HOUSE_API_KEY"),
    origin: origin.origin,
  });
  registerHausIngress(app, {
    token: optionalSecret("HA_TO_APP_TOKEN"),
    secret: optionalSecret("HA_TO_APP_HMAC_SECRET"),
    recordAccess: (event) => recordHausAccess(db, event, clockStaff),
  });
  registerDoorSync(app, db, {
    token: optionalSecret("DOOR_SYNC_TOKEN"),
    secret: optionalSecret("DOOR_SYNC_HMAC_SECRET"),
    origin: origin.origin,
  });
  registerPresenceStripe(app, {
    origin: origin.origin,
    secret: optionalSecret("PRESENCE_STRIPE_WEBHOOK_SECRET"),
    priceTierMap: process.env.STRIPE_PRICE_TIER_MAP,
    store: presenceStripeStore(db),
  });
  registerVisit(app, {
    origin: origin.origin,
    secret: sessionKey,
    trustedProxyIps: process.env.PRESENCE_VISIT_TRUSTED_PROXY_IPS,
    submit: (input) => submitVisit(db, input),
    welcome: presenceWelcomeSender(
      mailKey,
      process.env.PRESENCE_VISIT_EMAIL_FROM,
    ),
  });
  registerOnboarding(app, db, {
    origin: onboardingOrigin.origin,
    secret: sessionKey,
    wifiSsid: process.env.WIFI_SSID?.trim(),
    privateBucket: process.env.PRESENCE_ONBOARDING_SELFIE_BUCKET,
    mailKey,
    mailFrom: process.env.PRESENCE_ONBOARDING_EMAIL_FROM,
  });
}
