export const DOOR_SYNC_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UUID = new RegExp(DOOR_SYNC_UUID.source, "i");

type RosterRow = {
  door_user_id: string;
  presence_id: string | null;
  email: string | null;
  revision: number | null;
};
type RemovedRow = { presence_id: string; door_user_id: string };
export type SyncBody = {
  sync_id: string;
  enrolled: RemovedRow | null;
  roster: RosterRow[];
  removed: RemovedRow[];
};

function doorId(value: unknown): string | null {
  if (typeof value !== "string" || value.length < 1 || value.length > 60)
    return null;
  if (value !== value.trim() || /[\u0000-\u001f\u007f]/.test(value))
    return null;
  return value;
}

function parseEmail(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 200) return undefined;
  return trimmed.toLowerCase();
}

function parseId(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string" || !UUID.test(value)) return undefined;
  return value.toLowerCase();
}

export function parseDoorSync(
  raw: string,
): { ok: true; value: SyncBody } | { ok: false; error: string } {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, error: "body: invalid JSON" };
  }
  if (!data || typeof data !== "object" || Array.isArray(data))
    return { ok: false, error: "body: invalid" };
  const body = data as Record<string, unknown>;
  if (!("sync_id" in body)) return { ok: false, error: "sync_id: required" };
  const syncId = parseId(body.sync_id);
  if (!syncId) return { ok: false, error: "sync_id: invalid" };
  if (!("enrolled" in body)) return { ok: false, error: "enrolled: required" };
  let enrolled: SyncBody["enrolled"] = null;
  if (body.enrolled !== null) {
    if (
      !body.enrolled ||
      typeof body.enrolled !== "object" ||
      Array.isArray(body.enrolled)
    ) {
      return { ok: false, error: "enrolled: invalid" };
    }
    const row = body.enrolled as Record<string, unknown>;
    const presenceId = parseId(row.presence_id);
    const door = doorId(row.door_user_id);
    if (!presenceId)
      return { ok: false, error: "enrolled: presence_id invalid" };
    if (!door) return { ok: false, error: "enrolled: door_user_id invalid" };
    enrolled = { presence_id: presenceId, door_user_id: door };
  }
  if (!Array.isArray(body.roster))
    return { ok: false, error: "roster: invalid" };
  if (body.roster.length > 2000)
    return { ok: false, error: "roster: too large" };
  const roster: RosterRow[] = [];
  const doors = new Set<string>();
  const ids = new Set<string>();
  for (const item of body.roster) {
    if (!item || typeof item !== "object" || Array.isArray(item))
      return { ok: false, error: "roster: invalid" };
    const row = item as Record<string, unknown>;
    if (
      !("door_user_id" in row) ||
      !("presence_id" in row) ||
      !("email" in row)
    ) {
      return { ok: false, error: "roster: field required" };
    }
    const door = doorId(row.door_user_id);
    if (!door) return { ok: false, error: "roster: door_user_id invalid" };
    if (doors.has(door))
      return { ok: false, error: "roster: duplicate door_user_id" };
    doors.add(door);
    const presenceId = parseId(row.presence_id);
    if (presenceId === undefined)
      return { ok: false, error: "roster: presence_id invalid" };
    if (presenceId) {
      if (ids.has(presenceId))
        return { ok: false, error: "roster: duplicate presence_id" };
      ids.add(presenceId);
    }
    const email = parseEmail(row.email);
    if (email === undefined)
      return { ok: false, error: "roster: email invalid" };
    const revision = row.revision ?? null;
    if (
      revision !== null &&
      (typeof revision !== "number" ||
        !Number.isInteger(revision) ||
        revision < 0 ||
        revision > 2147483647)
    )
      return { ok: false, error: "roster: revision invalid" };
    roster.push({
      door_user_id: door,
      presence_id: presenceId,
      email,
      revision,
    });
  }
  if (enrolled) {
    const hit = roster.some(
      (row) =>
        row.presence_id === enrolled.presence_id &&
        row.door_user_id === enrolled.door_user_id,
    );
    if (!hit) return { ok: false, error: "enrolled: roster mismatch" };
  }
  const removed: RemovedRow[] = [];
  if ("removed" in body && body.removed !== undefined) {
    if (!Array.isArray(body.removed))
      return { ok: false, error: "removed: invalid" };
    if (body.removed.length > 2000)
      return { ok: false, error: "removed: too large" };
    const seenRemoved = new Set<string>();
    for (const item of body.removed) {
      if (!item || typeof item !== "object" || Array.isArray(item))
        return { ok: false, error: "removed: invalid" };
      const row = item as Record<string, unknown>;
      const presenceId = parseId(row.presence_id);
      const door = doorId(row.door_user_id);
      if (!presenceId)
        return { ok: false, error: "removed: presence_id invalid" };
      if (!door) return { ok: false, error: "removed: door_user_id invalid" };
      if (seenRemoved.has(presenceId))
        return { ok: false, error: "removed: duplicate" };
      seenRemoved.add(presenceId);
      if (
        roster.some(
          (entry) =>
            entry.presence_id === presenceId || entry.door_user_id === door,
        )
      ) {
        return { ok: false, error: "removed: still on roster" };
      }
      removed.push({ presence_id: presenceId, door_user_id: door });
    }
  }
  return { ok: true, value: { sync_id: syncId, enrolled, roster, removed } };
}
