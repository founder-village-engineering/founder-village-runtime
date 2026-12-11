import { randomUUID } from "node:crypto";
import type pg from "pg";
import { transaction } from "../../../packages/database/index.ts";
import { communityId } from "../../../packages/frontend-contracts/founder-village-app/members.ts";

export const presenceTenant = communityId;
export const frontDoor = "front-door";
type Scope = "house" | "haus" | "door" | "stripe" | "visit" | "onboarding";

export async function lockPresenceWrites(client: pg.PoolClient) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    `presence:${presenceTenant}`,
  ]);
}

export function presenceContext<T>(
  db: pg.Pool,
  scope: Scope,
  write: boolean,
  run: (client: pg.PoolClient) => Promise<T>,
  actor = "",
) {
  return transaction(db, async (client) => {
    await client.query(
      "SELECT set_config('fv.tenant',$1,true),set_config('fv.presence_route',$2,true),set_config('fv.actor',$3,true)",
      [presenceTenant, scope, actor],
    );
    if (write) await lockPresenceWrites(client);
    return run(client);
  });
}

export type Person = {
  id: string;
  source_uuid: string | null;
  external_id: string | null;
  name: string;
  full_name: string | null;
  facial_id: string | null;
  kind: "member" | "staff" | "guest" | "unknown";
  active: boolean;
  email: string | null;
  phone: string | null;
  notes: string | null;
  company: string | null;
  photo_url: string | null;
  photo_version: number | null;
  created_at: Date;
  updated_at: Date;
};

export const publicId = (person: Person) => person.source_uuid ?? person.id;

export function nameKey(name: string) {
  return name.toLowerCase();
}

export function normalizePhone(raw: unknown) {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  let explicit = text.startsWith("+");
  let digits = text.replace(/\D/g, "");
  if (digits.startsWith("00")) {
    digits = digits.slice(2);
    explicit = true;
  }
  if (digits.length < 8 || digits.length > 15) return null;
  if (explicit) return `+${digits}`;
  if (digits.startsWith("0") && (digits.length === 11 || digits.length === 12))
    digits = digits.slice(1);
  if ((digits.length === 12 || digits.length === 13) && digits.startsWith("55"))
    return `+${digits}`;
  return digits.length === 10 || digits.length === 11 ? `+55${digits}` : null;
}

const personFields = `id, source_uuid, external_id, name, full_name, facial_id, kind, active,
  email, phone, notes, company, photo_url, photo_version, created_at, updated_at`;

export async function personByRef(c: pg.PoolClient, ref: string) {
  return (
    await c.query<Person>(
      `SELECT ${personFields} FROM app.presence_people WHERE tenant_id=$1
     AND (source_uuid=$2 OR id::text=$2 OR external_id=$2)
     ORDER BY (source_uuid=$2) DESC NULLS LAST, id LIMIT 1`,
      [presenceTenant, ref],
    )
  ).rows[0];
}

export async function personByFace(c: pg.PoolClient, face: string) {
  return (
    await c.query<Person>(
      `SELECT ${personFields} FROM app.presence_people p WHERE tenant_id=$1 AND
     (facial_id=$2 OR EXISTS (SELECT 1 FROM app.presence_person_facial_ids f
      WHERE f.tenant_id=p.tenant_id AND f.person_id=p.id AND f.facial_id=$2))
     ORDER BY (facial_id=$2) DESC NULLS LAST, id LIMIT 1`,
      [presenceTenant, face],
    )
  ).rows[0];
}

export type PresenceEvent = {
  id: string;
  person_id: string;
  seq: string;
  area: string;
  type: string;
  at: Date;
  source: string | null;
  device: string | null;
  direction: string | null;
  external_id: string | null;
};

export async function addEvent(
  c: pg.PoolClient,
  event: {
    person: string;
    area: string;
    type: string;
    at: Date;
    source?: string;
    device?: string;
    externalId?: string;
    direction?: string;
    meta?: unknown;
    reason?: string;
    reasonDetail?: string;
    hostName?: string;
    hostPerson?: string;
  },
) {
  const row = (
    await c.query<PresenceEvent>(
      `INSERT INTO app.presence_events
      (id,tenant_id,seq,person_id,area,type,at,source,device,external_id,direction,meta,reason,reason_detail,host_member_name,host_person_id)
      SELECT $1,$2,coalesce(max(seq),0)+1,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15
        FROM app.presence_events WHERE tenant_id=$2
      RETURNING id,person_id,seq,area,type,at,source,device,direction,external_id`,
      [
        randomUUID(),
        presenceTenant,
        event.person,
        event.area,
        event.type,
        event.at,
        event.source,
        event.device,
        event.externalId,
        event.direction,
        event.meta,
        event.reason,
        event.reasonDetail,
        event.hostName,
        event.hostPerson,
      ],
    )
  ).rows[0];
  if (!row) throw new Error("Presence event insert returned no row");
  return row;
}

export async function lastMovement(
  c: pg.PoolClient,
  person: string,
  area: string,
  at?: Date,
) {
  return (
    await c.query<PresenceEvent>(
      `SELECT id,person_id,seq,area,type,at,source,device,direction,external_id
     FROM app.presence_events WHERE tenant_id=$1 AND person_id=$2 AND area=$3
     AND type IN ('in','out') AND ($4::timestamptz IS NULL OR at<=$4)
     ORDER BY at DESC, seq DESC LIMIT 1`,
      [presenceTenant, person, area, at],
    )
  ).rows[0];
}
