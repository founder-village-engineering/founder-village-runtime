import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import {
  createIpLimiter,
  InvalidEvent,
  parseEvent,
  type HausAccessEvent,
  type HausOutcome,
} from "./haus-body.ts";
import {
  equal,
  hasBearer,
  header,
  rawBodies,
  signed,
  unauthorized,
  unavailable,
} from "./protocol.ts";
import {
  addEvent,
  frontDoor,
  lastMovement,
  personByFace,
  personByRef,
  presenceContext,
  presenceTenant,
} from "./store.ts";

export function recordHausAccess(
  db: pg.Pool,
  event: HausAccessEvent,
  clockStaff: ReadonlyMap<string, string>,
): Promise<HausOutcome> {
  return presenceContext(db, "haus", true, async (c) => {
    const existing = await c.query(
      "SELECT 1 FROM app.presence_haus_access_events WHERE tenant_id=$1 AND event_uid=$2",
      [presenceTenant, event.eventUid],
    );
    if (existing.rowCount) return "duplicate";
    const person =
      (event.facialId && (await personByFace(c, event.facialId))) ||
      (await personByFace(c, event.personRef)) ||
      (event.personType === "guest"
        ? await personByRef(c, event.personRef)
        : undefined);
    const at = new Date(event.occurredAt);
    let skip: string | undefined;
    let presenceEvent: string | undefined;
    if (person) {
      const externalId = `haus:${event.eventUid}`;
      if (event.test) skip = "test";
      else if (!person.active || person.kind === "unknown") skip = "ineligible";
      else if (
        event.source === "app" &&
        event.requestId &&
        (
          await c.query(
            `SELECT 1 FROM app.presence_events WHERE tenant_id=$1 AND area=$2 AND type='in'
         AND (external_id IN ($3,'app:'||$3) OR (person_id=$4 AND meta->>'request_id'=$3)) LIMIT 1`,
            [presenceTenant, frontDoor, event.requestId, person.id],
          )
        ).rowCount
      )
        skip = "request_id";
      else {
        const prior = await lastMovement(c, person.id, frontDoor, at);
        const next = (
          await c.query<{ type: string }>(
            `SELECT type FROM app.presence_events WHERE tenant_id=$1 AND person_id=$2
           AND area=$3 AND type IN ('in','out') AND at>$4 ORDER BY at,seq LIMIT 1`,
            [presenceTenant, person.id, frontDoor, at],
          )
        ).rows[0];
        if (
          prior?.type === "in" ||
          next?.type === "in" ||
          (
            await c.query(
              "SELECT 1 FROM app.presence_events WHERE tenant_id=$1 AND external_id=$2 LIMIT 1",
              [presenceTenant, externalId],
            )
          ).rowCount
        )
          skip = "open_visit";
        else {
          presenceEvent = (
            await addEvent(c, {
              person: person.id,
              area: frontDoor,
              type: "in",
              at,
              externalId,
              source: event.source,
              device: event.deviceId ?? "app",
              meta:
                event.source === "app" && event.requestId
                  ? { request_id: event.requestId }
                  : undefined,
            })
          ).id;
        }
      }
      if (
        !event.test &&
        event.credential === "face" &&
        person.kind === "staff" &&
        person.active
      ) {
        const face = event.facialId ?? event.personRef;
        const slug = clockStaff.get(face);
        if (slug) {
          await c.query(
            `WITH clock AS (
               SELECT ($4::timestamptz AT TIME ZONE 'America/Sao_Paulo') AS local
             ), prior AS (
               SELECT id FROM app.presence_face_clock_ins, clock WHERE tenant_id=$2 AND slug=$7
                 AND sp_day=local::date ORDER BY created_at LIMIT 1
             ), renewed AS (
               UPDATE app.presence_face_clock_ins SET event_uid=$3,person_id=$5,facial_id=$6,
                 clock_hhmm=to_char(clock.local,'HH24:MI'),status='pending',attempts=0,updated_at=now(),
                 hub_status=NULL,last_error=NULL FROM clock,prior
               WHERE presence_face_clock_ins.id=prior.id AND status IN ('ok','duplicate')
                 AND updated_at < now() - interval '60 seconds'
             )
             INSERT INTO app.presence_face_clock_ins
              (id,tenant_id,event_uid,sp_day,person_id,facial_id,slug,clock_hhmm,status,attempts,created_at,updated_at)
             SELECT $1,$2,$3,local::date,$5,$6,$7,to_char(local,'HH24:MI'),'pending',0,now(),now()
             FROM clock WHERE NOT EXISTS (SELECT 1 FROM prior)`,
            [
              randomUUID(),
              presenceTenant,
              event.eventUid,
              at,
              person.id,
              face,
              slug,
            ],
          );
        }
      }
    }
    await c.query(
      `INSERT INTO app.presence_haus_access_events (id,tenant_id,event_uid,occurred_at,source,decision,
       door_opened,person_type,person_ref,facial_id,person_name,credential,luma_event_id,action,
       device_id,request_id,test,raw,person_id,presence_event_id,skip_reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
      [
        randomUUID(),
        presenceTenant,
        event.eventUid,
        at,
        event.source,
        event.decision,
        event.doorOpened,
        event.personType,
        event.personRef,
        event.facialId,
        event.personName,
        event.credential,
        event.lumaEventId,
        event.action,
        event.deviceId,
        event.requestId,
        event.test,
        event.raw,
        person?.id,
        presenceEvent,
        skip,
      ],
    );
    return person ? "created" : "unmatched";
  });
}

export function registerHausIngress(
  app: FastifyInstance,
  options: {
    token: string;
    secret: string;
    recordAccess: (event: HausAccessEvent) => Promise<HausOutcome>;
  },
) {
  app.register(async (routes) => {
    rawBodies(routes);
    const authenticatedLimit = createIpLimiter();
    const unauthenticatedLimit = createIpLimiter();
    routes.addHook("onRequest", async (req, reply) => {
      reply.header("cache-control", "no-store");
      const allowed = hasBearer(req, options.token);
      if (!(allowed ? authenticatedLimit : unauthenticatedLimit)(req.ip))
        return reply.code(503).send(unavailable);
      if (!allowed) return reply.code(401).send(unauthorized);
    });
    routes.setErrorHandler((error: { code?: string }, _req, reply) => {
      if (error.code === "FST_ERR_CTP_BODY_TOO_LARGE")
        return reply.code(422).send({ ok: false, error: "body: too large" });
      return reply.code(422).send({ ok: false, error: "body: invalid JSON" });
    });
    routes.get("/api/haus/v1/health", async () => ({ ok: true }));
    routes.post(
      "/api/haus/v1/access-events",
      { bodyLimit: 16 * 1024 },
      async (req, reply) => {
        const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const signature = /^sha256=([0-9a-f]{64})$/.exec(
          header(req, "x-haus-signature"),
        )?.[1];
        if (
          !options.secret ||
          !signature ||
          !equal(signature, signed(options.secret, raw))
        )
          return reply.code(401).send(unauthorized);
        try {
          const event = parseEvent(raw);
          const outcome = await options.recordAccess(event);
          const result = { ok: true, event_uid: event.eventUid };
          if (outcome === "duplicate")
            return reply.code(409).send({ ...result, duplicate: true });
          if (outcome === "unmatched")
            return reply.send({ ...result, unmatched: true });
          return reply.code(201).send(result);
        } catch (error) {
          if (error instanceof InvalidEvent)
            return reply.code(422).send({ ok: false, error: error.message });
          return reply.code(500).send(unavailable);
        }
      },
    );
  });
}
