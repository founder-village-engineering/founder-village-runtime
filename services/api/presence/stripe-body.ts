import crypto from "node:crypto";
export const MAX_STRIPE_BODY = 256 * 1024;
const TOLERANCE_SEC = 300;
const TIERS = ["nomadic", "residence", "fellow", "other"] as const;
export type AdmissionTier = (typeof TIERS)[number];

export type PresenceStripeInvoiceInput = {
  eventId: string;
  eventCreated?: number;
  priceId?: string;
  tier?: AdmissionTier;
  customerId?: string;
  email?: string;
  name?: string;
  subscriptionId?: string;
  periodStart?: number;
  periodEnd?: number;
};

export type PresenceStripeSubscriptionUpdatedInput = {
  eventId: string;
  eventCreated: number;
  subscriptionId: string;
  periodEnd: number;
  periodStart?: number;
};

export type PresenceStripeSubscriptionDeletedInput = {
  eventId: string;
  eventCreated: number;
  subscriptionId: string;
};

export type PresenceStripeInvoiceOutcome = {
  outcome: "duplicate" | "recorded";
  mode?: string;
  personId?: string;
  exceptionReason?: string;
};

export type PresenceStripeSubscriptionOutcome = {
  outcome: "ignored" | "duplicate" | "recorded";
  personId?: string;
  expired?: boolean;
};

export type PresenceStripeStore = {
  recordInvoicePaid(
    input: PresenceStripeInvoiceInput,
  ): Promise<PresenceStripeInvoiceOutcome>;
  recordSubscriptionUpdated(
    input: PresenceStripeSubscriptionUpdatedInput,
  ): Promise<PresenceStripeSubscriptionOutcome>;
  recordSubscriptionDeleted(
    input: PresenceStripeSubscriptionDeletedInput,
  ): Promise<PresenceStripeSubscriptionOutcome>;
};

function macEq(sig: string, expected: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(sig) || sig.length !== expected.length)
    return false;
  return crypto.timingSafeEqual(
    Buffer.from(sig, "utf8"),
    Buffer.from(expected, "utf8"),
  );
}

export function stripeSignatureOk(
  rawBody: string | Buffer,
  header: string | null | undefined,
  secret: string,
  nowMs = Date.now(),
): boolean {
  if (!secret || !header) return false;
  let timestamp = "";
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq);
    const value = trimmed.slice(eq + 1);
    if (key === "t") timestamp = value;
    else if (key === "v1" && value) signatures.push(value);
  }
  if (!/^\d{1,12}$/.test(timestamp) || signatures.length === 0) return false;
  const seconds = Number(timestamp);
  if (Math.abs(nowMs / 1000 - seconds) > TOLERANCE_SEC) return false;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}.`, "utf8")
    .update(rawBody)
    .digest("hex");
  return signatures.some((sig) => macEq(sig, expected));
}

/** Empty or missing raw is an empty map. Invalid JSON or an unknown tier is null. */
export function readPriceTierMap(
  raw: string | undefined,
): Map<string, AdmissionTier> | null {
  if (raw == null || raw.trim() === "") return new Map();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return null;
  const map = new Map<string, AdmissionTier>();
  for (const [key, value] of Object.entries(parsed)) {
    if (!key || key !== key.trim() || key.length > 120) return null;
    if (typeof value !== "string" || !TIERS.includes(value as AdmissionTier))
      return null;
    map.set(key, value as AdmissionTier);
  }
  return map;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function token(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value !== value.trim() || value.length < 1 || value.length > 120)
    return null;
  if (/\s/.test(value) || value.includes("@")) return null;
  return value;
}

function normEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  if (email.length < 3 || email.length > 120) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

function personName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim();
  if (name.length < 1 || name.length > 120) return null;
  return name;
}

function priceToken(value: unknown): string | null {
  if (typeof value === "string") return token(value);
  const row = asRecord(value);
  return row ? token(row.id) : null;
}

function unixSeconds(value: unknown): number | null {
  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value > 0 &&
    value < 10_000_000_000
  ) {
    return value;
  }
  if (typeof value === "string" && /^\d{1,10}$/.test(value)) {
    const n = Number(value);
    return n > 0 ? n : null;
  }
  return null;
}

function unixPairMs(
  startRaw: unknown,
  endRaw: unknown,
): { start: number; end: number } | null {
  const start = unixSeconds(startRaw);
  const end = unixSeconds(endRaw);
  if (start == null || end == null || end <= start) return null;
  return { start: start * 1000, end: end * 1000 };
}

function isProrationLine(row: Record<string, unknown>): boolean {
  if (row.proration === true) return true;
  const parent = asRecord(row.parent);
  if (!parent) return false;
  const subDetails = asRecord(parent.subscription_item_details);
  if (subDetails?.proration === true) return true;
  const invDetails = asRecord(parent.invoice_item_details);
  if (invDetails?.proration === true) return true;
  return false;
}

function linePrice(line: unknown): string | "conflict" | null {
  const row = asRecord(line);
  if (!row || isProrationLine(row)) return null;
  const fromPrice = priceToken(row.price);
  const pricing = asRecord(row.pricing);
  const details = pricing ? asRecord(pricing.price_details) : null;
  const fromDetails = details ? priceToken(details.price) : null;
  if (fromPrice && fromDetails && fromPrice !== fromDetails) return "conflict";
  return fromPrice ?? fromDetails;
}

function linePeriodMs(line: unknown): { start: number; end: number } | null {
  const row = asRecord(line);
  if (!row || isProrationLine(row)) return null;
  const period = asRecord(row.period);
  if (!period) return null;
  return unixPairMs(period.start, period.end);
}

function paidPeriodMs(
  invoice: Record<string, unknown>,
  priceId: string | null,
): { start: number; end: number } | null {
  const lines = asRecord(invoice.lines);
  const dataLines = lines && Array.isArray(lines.data) ? lines.data : [];
  if (priceId) {
    for (const line of dataLines) {
      if (linePrice(line) !== priceId) continue;
      const found = linePeriodMs(line);
      if (found) return found;
    }
  }
  return unixPairMs(invoice.period_start, invoice.period_end);
}

function resolveTier(
  priceIds: string[] | "conflict",
  map: Map<string, AdmissionTier>,
): { tier: AdmissionTier; priceId: string } | null {
  if (priceIds === "conflict" || priceIds.length === 0) return null;
  const tiers = priceIds.map((id) => map.get(id) ?? null);
  if (tiers.some((t) => t == null)) return null;
  const tier = tiers[0];
  const priceId = priceIds[0];
  if (!priceId || !tier || tiers.some((item) => item !== tier)) return null;
  return { tier, priceId };
}

function ledgerPrice(
  priceIds: string[] | "conflict",
  resolved: { priceId: string } | null,
): string | null {
  if (resolved) return resolved.priceId;
  if (priceIds === "conflict" || priceIds.length !== 1) return null;
  return priceIds[0] ?? null;
}

export function parseInvoicePaidPayload(
  body: unknown,
  map: Map<string, AdmissionTier>,
): PresenceStripeInvoiceInput | null {
  const root = asRecord(body);
  const eventId = root ? token(root.id) : null;
  if (!root || !eventId) return null;
  const data = asRecord(root.data);
  const invoice = data ? asRecord(data.object) : null;
  if (!invoice) return null;

  const customer = asRecord(invoice.customer);
  const customerId =
    token(invoice.customer) ?? (customer ? token(customer.id) : null);
  const email =
    normEmail(invoice.customer_email) ??
    (customer ? normEmail(customer.email) : null);
  const name =
    personName(invoice.customer_name) ??
    (customer ? personName(customer.name) : null);
  const subscription = asRecord(invoice.subscription);
  const parent = asRecord(invoice.parent);
  const parentSubDetails = parent
    ? asRecord(parent.subscription_details)
    : null;
  const parentSubObj = parentSubDetails
    ? asRecord(parentSubDetails.subscription)
    : null;
  const subscriptionId =
    token(invoice.subscription) ??
    (subscription ? token(subscription.id) : null) ??
    (parentSubDetails ? token(parentSubDetails.subscription) : null) ??
    (parentSubObj ? token(parentSubObj.id) : null);

  const lines = asRecord(invoice.lines);
  const dataLines = lines && Array.isArray(lines.data) ? lines.data : [];
  let priceIds: string[] | "conflict" = [];
  for (const line of dataLines) {
    const price = linePrice(line);
    if (price === "conflict") {
      priceIds = "conflict";
      break;
    }
    if (price && !priceIds.includes(price)) priceIds.push(price);
  }

  const resolved = resolveTier(priceIds, map);
  const priceId = ledgerPrice(priceIds, resolved);
  const period = paidPeriodMs(invoice, priceId);

  return {
    eventId,
    eventCreated: unixSeconds(root.created) ?? undefined,
    ...(priceId ? { priceId } : {}),
    ...(resolved ? { tier: resolved.tier } : {}),
    ...(customerId ? { customerId } : {}),
    ...(email ? { email } : {}),
    ...(name ? { name } : {}),
    ...(subscriptionId ? { subscriptionId } : {}),
    ...(period ? { periodStart: period.start, periodEnd: period.end } : {}),
  };
}

function subscriptionPeriodMs(
  subscription: Record<string, unknown>,
): { start: number | null; end: number } | null {
  let end = unixSeconds(subscription.current_period_end);
  let start = unixSeconds(subscription.current_period_start);
  if (end == null) {
    const items = asRecord(subscription.items);
    const data = items && Array.isArray(items.data) ? items.data : [];
    const first = asRecord(data[0]);
    if (first) {
      end = unixSeconds(first.current_period_end);
      start = start ?? unixSeconds(first.current_period_start);
    }
  }
  if (end == null) return null;
  return {
    start: start == null ? null : start * 1000,
    end: end * 1000,
  };
}

type ParsedSubscription =
  | { kind: "invalid" }
  | { kind: "ignored" }
  | {
      kind: "ok";
      eventId: string;
      eventCreated: number | null;
      subscriptionId: string;
      status: string | null;
      period: { start: number | null; end: number } | null;
    };

export function parseSubscriptionPayload(body: unknown): ParsedSubscription {
  const root = asRecord(body);
  const eventId = root ? token(root.id) : null;
  if (!root || !eventId) return { kind: "invalid" };
  const data = asRecord(root.data);
  const subscription = data ? asRecord(data.object) : null;
  if (!subscription || subscription.object !== "subscription")
    return { kind: "ignored" };
  const subscriptionId = token(subscription.id);
  if (!subscriptionId) return { kind: "ignored" };
  const status =
    typeof subscription.status === "string" ? subscription.status : null;
  return {
    kind: "ok",
    eventId,
    eventCreated: unixSeconds(root.created),
    subscriptionId,
    status,
    period: subscriptionPeriodMs(subscription),
  };
}

export function eventTypeOf(body: unknown): string | null {
  const root = asRecord(body);
  return root && typeof root.type === "string" ? root.type : null;
}
