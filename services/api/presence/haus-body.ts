const WINDOW_MS = 5 * 60_000;
const MAX_REQUESTS = 300;
const MAX_TRACKED_IPS = 10_000;
const SECRET_KEYS = new Set([
  "token",
  "secret",
  "password",
  "authorization",
  "hmac",
  "qrcode_value",
]);

export type HausAccessEvent = {
  eventUid: string;
  occurredAt: number;
  source: "app" | "idface";
  decision: "granted";
  doorOpened: boolean;
  personType: "member" | "guest";
  personRef: string;
  facialId?: string;
  personName: string;
  credential: "face" | "qrcode" | "app";
  lumaEventId?: string;
  action: "entry" | "checkin";
  deviceId?: string;
  requestId?: string;
  test: boolean;
  raw: string;
};

export type HausOutcome = "created" | "duplicate" | "unmatched";

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
}

export class InvalidEvent extends Error {}

function field(
  value: unknown,
  name: string,
  max: number,
  optional = false,
): string | undefined {
  if (optional && (value === undefined || value === null || value === ""))
    return;
  if (typeof value !== "string") {
    throw new InvalidEvent(
      `${name}: ${optional ? "must be a string or null" : "required"}`,
    );
  }
  const trimmed = value.trim();
  if (!optional && !trimmed) throw new InvalidEvent(`${name}: required`);
  if (trimmed.length > max)
    throw new InvalidEvent(`${name}: longer than ${max}`);
  return trimmed;
}

function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  const object = record(value);
  if (!object) return value;
  return Object.fromEntries(
    Object.entries(object).map(([key, inner]) => [
      key,
      SECRET_KEYS.has(key.toLowerCase()) ? "redacted" : redact(inner),
    ]),
  );
}

export function parseEvent(raw: Buffer): HausAccessEvent {
  let b: Record<string, unknown> | undefined;
  try {
    b = record(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)),
    );
  } catch {
    throw new InvalidEvent("body: invalid JSON");
  }
  if (!b) throw new InvalidEvent("body: invalid JSON");
  const eventUid = field(b.event_uid, "event_uid", 128)!;
  const occurredAt =
    typeof b.occurred_at === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?-03:00$/.test(b.occurred_at)
      ? Date.parse(b.occurred_at)
      : NaN;
  if (!Number.isFinite(occurredAt))
    throw new InvalidEvent("occurred_at: must be ISO 8601 with offset -03:00");
  if (occurredAt > Date.now() + 60_000)
    throw new InvalidEvent("occurred_at: in the future");
  if (b.source !== "app" && b.source !== "idface")
    throw new InvalidEvent("source: must be idface or app");
  if (b.decision !== "granted")
    throw new InvalidEvent("decision: must be granted");
  if (typeof b.door_opened !== "boolean")
    throw new InvalidEvent("door_opened: must be true or false");
  const person = record(b.person);
  if (!person) throw new InvalidEvent("person: required");
  if (person.type !== "member" && person.type !== "guest")
    throw new InvalidEvent("person.type: must be member or guest");
  const personRef = field(person.person_id, "person.person_id", 128)!;
  if (typeof person.name !== "string")
    throw new InvalidEvent("person.name: required");
  if (person.name.length > 120)
    throw new InvalidEvent("person.name: longer than 120");
  const facialId = field(person.facial_id, "person.facial_id", 60, true);
  if (
    b.credential !== "face" &&
    b.credential !== "qrcode" &&
    b.credential !== "app"
  ) {
    throw new InvalidEvent("credential: must be face, qrcode, or app");
  }
  const lumaEventId = field(b.event_id, "event_id", 80, true);
  if (b.action !== "entry" && b.action !== "checkin")
    throw new InvalidEvent("action: must be entry or checkin");
  if (!("device_id" in b)) throw new InvalidEvent("device_id: required");
  const deviceId =
    b.source === "app" && b.device_id === null
      ? undefined
      : field(b.device_id, "device_id", 80);
  const requestId = field(b.request_id, "request_id", 128, true);
  if ("test" in b && typeof b.test !== "boolean")
    throw new InvalidEvent("test: must be true or false");
  if ("raw" in b && !record(b.raw))
    throw new InvalidEvent("raw: must be an object");
  return {
    eventUid,
    occurredAt,
    source: b.source,
    decision: b.decision,
    doorOpened: b.door_opened,
    personType: person.type,
    personRef,
    facialId,
    personName: person.name,
    credential: b.credential,
    lumaEventId,
    action: b.action,
    deviceId,
    requestId,
    test: b.test === true,
    raw: JSON.stringify(redact(b)),
  };
}

export function createIpLimiter() {
  const attempts = new Map<string, number[]>();
  return (ip: string): boolean => {
    const now = Date.now();
    const earliest = now - WINDOW_MS;
    if (!attempts.has(ip) && attempts.size >= MAX_TRACKED_IPS) {
      for (const [key, times] of attempts) {
        if ((times.at(-1) ?? earliest) <= earliest) attempts.delete(key);
      }
      if (attempts.size >= MAX_TRACKED_IPS) return false;
    }
    const recent = (attempts.get(ip) ?? []).filter((time) => time > earliest);
    if (recent.length >= MAX_REQUESTS) return false;
    recent.push(now);
    attempts.set(ip, recent);
    return true;
  };
}
