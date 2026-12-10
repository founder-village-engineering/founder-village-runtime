import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { DOOR_SYNC_UUID, parseDoorSync, type SyncBody } from "./door-body.ts";
import { presenceObjects } from "./objects.ts";
import {
  equal,
  hasBearer,
  header,
  rawBodies,
  signed,
  unavailable,
  unauthorized,
} from "./protocol.ts";
import { presenceContext, presenceTenant } from "./store.ts";

const path = "/api/haus/v1/door-sync";
const skew = 300_000;
const photoSeconds = 120;
const maxBody = 1_000_000;
const invalid = (error: string) => ({
  status: 422,
  body: { ok: false, error },
});

type DoorPerson = {
  id: string;
  source_uuid: string;
  name: string;
  email: string | null;
  kind: "member" | "staff";
  facial_id: string | null;
  payment_eligible: boolean | null;
  admission_status: string | null;
  door_confirmed_at: Date | null;
  door_revision: number;
};

export async function queueDoorAccess(
  c: pg.PoolClient,
  tenant: string,
  person: string,
  change: "removed" | "restored",
  face: string,
) {
  await c.query(
    `WITH latest AS (
       SELECT id FROM app.presence_door_access_jobs
       WHERE tenant_id=$1 AND person_id=$2 ORDER BY updated_at DESC,id DESC LIMIT 1
     ), reset AS (
       UPDATE app.presence_door_access_jobs j
       SET change=CASE WHEN j.id=l.id THEN $3 ELSE j.change END,
           status=CASE WHEN j.id=l.id THEN 'pending' ELSE 'done' END,
           facial_id=CASE WHEN j.id=l.id THEN $4 ELSE j.facial_id END,
           updated_at=CASE WHEN j.id=l.id THEN now() ELSE j.updated_at END
       FROM latest l WHERE j.tenant_id=$1 AND j.person_id=$2
         AND (j.id=l.id OR j.status='pending')
     )
     INSERT INTO app.presence_door_access_jobs(id,tenant_id,person_id,change,status,facial_id)
     SELECT $5,$1,$2,$3,'pending',$4 WHERE NOT EXISTS (SELECT 1 FROM latest)`,
    [tenant, person, change, face, randomUUID()],
  );
}

async function claimNonce(db: pg.Pool, nonce: string, now: number) {
  return presenceContext(db, "door", true, async (c) => {
    const expiry = new Date(now - 600_000);
    await c.query(
      `DELETE FROM app.presence_door_sync_nonces WHERE tenant_id=$1 AND
         (id IN (SELECT id FROM app.presence_door_sync_nonces WHERE tenant_id=$1 AND seen_at<$2
         ORDER BY seen_at LIMIT 128) OR (nonce=$3 AND seen_at<$2))`,
      [presenceTenant, expiry, nonce],
    );
    const result = await c.query(
      `INSERT INTO app.presence_door_sync_nonces (id,tenant_id,nonce,seen_at)
       VALUES ($1,$2,$3,$4) ON CONFLICT (tenant_id,nonce) DO NOTHING`,
      [randomUUID(), presenceTenant, nonce, new Date(now)],
    );
    return result.rowCount === 1;
  });
}

async function reconcile(db: pg.Pool, body: SyncBody, hash: string) {
  return presenceContext(db, "door", true, async (c) => {
    const receipt = (
      await c.query<{ body_sha256: string; response: unknown }>(
        "SELECT body_sha256,response FROM app.presence_door_sync_receipts WHERE tenant_id=$1 AND sync_id=$2",
        [presenceTenant, body.sync_id],
      )
    ).rows[0];
    if (receipt)
      return equal(hash, receipt.body_sha256)
        ? { status: 200, body: receipt.response }
        : { status: 409, body: { ok: false, error: "sync_id: already used" } };
    const people = (
      await c.query<DoorPerson>(
        `SELECT id,source_uuid,name,email,kind,facial_id,payment_eligible,admission_status,door_confirmed_at,door_revision
       FROM app.presence_people WHERE tenant_id=$1 AND source_uuid IS NOT NULL AND kind IN ('member','staff')`,
        [presenceTenant],
      )
    ).rows;
    const byUuid = new Map(
      people.map((person) => [person.source_uuid, person]),
    );
    const byEmail = new Map<string, DoorPerson[]>();
    for (const person of people) {
      if (!person.email) continue;
      const email = person.email.toLowerCase();
      const results = byEmail.get(email) ?? [];
      results.push(person);
      byEmail.set(email, results);
    }
    const owners = (
      await c.query<{ facial_id: string; person_id: string }>(
        `SELECT facial_id,id AS person_id FROM app.presence_people WHERE tenant_id=$1 AND facial_id IS NOT NULL
       UNION ALL SELECT facial_id,person_id FROM app.presence_person_facial_ids WHERE tenant_id=$1`,
        [presenceTenant],
      )
    ).rows;
    const byFace = new Map<string, Set<string>>();
    for (const owner of owners) {
      const ids = byFace.get(owner.facial_id) ?? new Set<string>();
      ids.add(owner.person_id);
      byFace.set(owner.facial_id, ids);
    }
    const unknown: { door_user_id: string; reason: string }[] = [];
    const conflicts: {
      door_user_id: string;
      reason: string;
      presence_id: string;
    }[] = [];
    const matches: {
      person: DoorPerson;
      door: string;
      revision: number | null;
    }[] = [];
    const removals: string[] = [];
    const seen = new Set<string>();
    let unchanged = 0;
    let updated = 0;
    for (const row of body.roster) {
      const door = row.door_user_id;
      const options = row.email ? (byEmail.get(row.email) ?? []) : [];
      if (!row.presence_id && options.length > 1) {
        unknown.push({ door_user_id: door, reason: "ambiguous_email" });
        continue;
      }
      const person = row.presence_id ? byUuid.get(row.presence_id) : options[0];
      if (!person) {
        unknown.push({ door_user_id: door, reason: "unknown_door_user" });
        continue;
      }
      if (
        row.presence_id &&
        options.some((candidate) => candidate.id !== person.id)
      )
        return invalid("roster: identity mismatch");
      if (seen.has(person.id)) return invalid("roster: duplicate person");
      seen.add(person.id);
      if (row.revision !== null && row.revision > person.door_revision)
        return invalid("roster: revision ahead of server");
      const reason =
        person.facial_id && person.facial_id !== door
          ? "facial_id_conflict"
          : !person.facial_id &&
              [...(byFace.get(door) ?? [])].some((id) => id !== person.id)
            ? "facial_id_taken"
            : !person.facial_id &&
                person.admission_status &&
                !["door_enrollment_pending", "id_sync_pending"].includes(
                  person.admission_status,
                )
              ? "not_ready"
              : null;
      if (reason)
        conflicts.push({
          door_user_id: door,
          presence_id: person.source_uuid,
          reason,
        });
      else matches.push({ person, door, revision: row.revision });
    }
    for (const row of body.removed) {
      const job = (
        await c.query<{ id: string; status: string }>(
          `SELECT id,status FROM app.presence_door_access_jobs WHERE tenant_id=$1 AND person_id=$2
         AND change='removed' AND facial_id=$3 ORDER BY (status='pending') DESC,updated_at DESC,id DESC LIMIT 1`,
          [presenceTenant, byUuid.get(row.presence_id)?.id, row.door_user_id],
        )
      ).rows[0];
      if (!job) continue;
      if (job.status === "done") unchanged++;
      else removals.push(job.id);
    }
    for (const { person, door, revision } of matches) {
      const transition = person.admission_status === "door_enrollment_pending";
      const activates =
        (transition || person.admission_status === "id_sync_pending") &&
        person.payment_eligible;
      const next = activates
        ? "access_active"
        : transition
          ? "id_sync_pending"
          : person.admission_status;
      const changed = !person.facial_id || activates;
      if (changed) updated++;
      else unchanged++;
      await c.query(
        `UPDATE app.presence_people SET facial_id=$3,admission_status=$4,
          active=CASE WHEN $5 THEN true ELSE active END,
          door_confirmed_at=CASE WHEN $5 THEN coalesce(door_confirmed_at,now()) ELSE door_confirmed_at END,
          door_synced_revision=greatest(door_synced_revision,$6::integer),
          updated_at=CASE WHEN $7 THEN now() ELSE updated_at END WHERE tenant_id=$1 AND id=$2`,
        [
          presenceTenant,
          person.id,
          door,
          next,
          Boolean(activates),
          changed || next === null || next === "access_active"
            ? revision
            : null,
          Boolean(changed || transition),
        ],
      );
      if (transition)
        await doorAudit(
          c,
          person.source_uuid,
          "status_change",
          "door_enrollment_pending",
          "id_sync_pending",
        );
      if (activates) {
        await doorAudit(
          c,
          person.source_uuid,
          "status_change",
          "id_sync_pending",
          "access_active",
        );
        if (!person.door_confirmed_at)
          await doorAudit(c, person.source_uuid, "door_confirmed");
      }
      if (revision !== null)
        await c.query(
          `UPDATE app.presence_door_access_jobs j SET status='done',updated_at=now()
           FROM app.presence_people p WHERE (p.tenant_id,p.id)=(j.tenant_id,j.person_id)
             AND j.tenant_id=$1 AND j.person_id=$2 AND j.change='restored'
             AND j.status='pending' AND j.facial_id=$3 AND p.door_revision=$4`,
          [presenceTenant, person.id, door, revision],
        );
    }
    const acknowledged = await c.query(
      `UPDATE app.presence_door_access_jobs SET status='done',updated_at=now()
       WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND change='removed' AND status='pending'`,
      [presenceTenant, removals],
    );
    updated += acknowledged.rowCount ?? 0;
    for (const row of [...conflicts, ...unknown]) {
      const person =
        "presence_id" in row ? byUuid.get(String(row.presence_id)) : undefined;
      const params = [
        presenceTenant,
        row.door_user_id,
        row.reason,
        body.sync_id,
      ];
      const result = await c.query(
        `UPDATE app.presence_door_sync_exceptions SET sync_id=$4,seen_at=now()
         WHERE tenant_id=$1 AND door_user_id=$2 AND reason=$3`,
        params,
      );
      if (!result.rowCount)
        await c.query(
          `INSERT INTO app.presence_door_sync_exceptions
          (tenant_id,door_user_id,reason,sync_id,seen_at,id,person_id) VALUES ($1,$2,$3,$4,now(),$5,$6)`,
          [...params, randomUUID(), person?.id],
        );
    }
    const sort = (a: { door_user_id: string }, b: typeof a) =>
      a.door_user_id < b.door_user_id
        ? -1
        : a.door_user_id > b.door_user_id
          ? 1
          : 0;
    const response = {
      ok: true,
      sync_id: body.sync_id,
      updated,
      unchanged,
      conflicts: conflicts.sort(sort),
      unknown: unknown.sort(sort),
    };
    await c.query(
      `INSERT INTO app.presence_door_sync_receipts (id,tenant_id,sync_id,body_sha256,response,received_at)
       VALUES ($1,$2,$3,$4,$5,now())`,
      [randomUUID(), presenceTenant, body.sync_id, hash, response],
    );
    return { status: 200, body: response };
  });
}

async function doorAudit(
  c: pg.PoolClient,
  ref: string,
  action: string,
  from?: string,
  to?: string,
) {
  await c.query(
    `INSERT INTO app.presence_admission_audits (id,tenant_id,at,actor,action,person_ref,from_status,to_status)
     VALUES ($1,$2,now(),'door-sync',$3,$4,$5,$6)`,
    [randomUUID(), presenceTenant, action, ref, from, to],
  );
}

async function listChanges(db: pg.Pool) {
  return presenceContext(
    db,
    "door",
    false,
    async (c) =>
      (
        await c.query<{
          id: string;
          presence_id: string;
          kind: string;
          name: string;
          email: string | null;
          facial_id: string | null;
          change: string;
          revision: number;
          changed_at: Date;
          selfie_object_key: string | null;
        }>(
          `SELECT p.id,p.source_uuid AS presence_id,p.kind,p.name,p.email,
       CASE WHEN j.id IS NULL THEN p.facial_id ELSE j.facial_id END AS facial_id,
       coalesce(j.change,CASE WHEN p.facial_id IS NULL THEN 'new' ELSE 'updated' END) AS change,
       p.door_revision AS revision,p.updated_at AS changed_at,p.selfie_object_key
     FROM app.presence_people p
       LEFT JOIN app.presence_door_access_jobs j ON j.tenant_id=p.tenant_id AND j.person_id=p.id AND j.status='pending'
     WHERE p.tenant_id=$1 AND p.kind IN ('member','staff') AND p.source_uuid IS NOT NULL
       AND (j.change='removed' OR p.selfie_object_key IS NOT NULL)
       AND (j.id IS NOT NULL OR (p.admission_status IS DISTINCT FROM 'access_expired'
         AND ((p.admission_status='door_enrollment_pending' AND p.facial_id IS NULL)
           OR (p.facial_id IS NOT NULL AND p.door_revision>coalesce(p.door_synced_revision,-1)))))
     ORDER BY p.door_revision,p.source_uuid,j.id`,
          [presenceTenant],
        )
      ).rows,
  );
}

export function registerDoorSync(
  app: FastifyInstance,
  db: pg.Pool,
  options: {
    token: string;
    secret: string;
    origin: string;
    now?: () => number;
  },
) {
  const now = options.now ?? Date.now;
  app.register(async (routes) => {
    rawBodies(routes);
    routes.addHook("onRequest", async (req, reply) => {
      reply.header("cache-control", "no-store");
      if (req.host !== new URL(options.origin).host)
        return reply.code(404).send();
    });
    routes.setErrorHandler((error: { code?: string }, _req, reply) =>
      error.code === "FST_ERR_CTP_BODY_TOO_LARGE"
        ? reply.code(422).send({ ok: false, error: "body: too large" })
        : reply.code(500).send(unavailable),
    );
    const verify =
      (operation: "health" | "changes" | "callback") =>
      async (req: FastifyRequest, reply: FastifyReply) => {
        const timestamp = header(req, "x-door-timestamp");
        const nonce = header(req, "x-door-nonce");
        const signature = /^sha256=([0-9a-f]{64})$/.exec(
          header(req, "x-door-signature").trim(),
        )?.[1];
        const time = now();
        if (
          !options.secret ||
          !hasBearer(req, options.token) ||
          !/^\d{10,12}$/.test(timestamp) ||
          Math.abs(time - Number(timestamp) * 1000) > skew ||
          !DOOR_SYNC_UUID.test(nonce) ||
          !signature ||
          req.method !== (operation === "callback" ? "POST" : "GET")
        )
          return reply.code(401).send(unauthorized);
        const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const hash = createHash("sha256").update(raw).digest("hex");
        const route = operation === "callback" ? path : `${path}/${operation}`;
        if (
          !equal(
            signature,
            signed(
              options.secret,
              [timestamp, nonce, req.method, route, hash].join("\n"),
            ),
          ) ||
          !(await claimNonce(db, nonce, time))
        )
          return reply.code(401).send(unauthorized);
        if (operation === "health") return { ok: true };
        if (operation === "callback") {
          const parsed = parseDoorSync(raw.toString("utf8"));
          if (!parsed.ok) return reply.code(422).send(parsed);
          const result = await reconcile(db, parsed.value, hash);
          return reply.code(result.status).send(result.body);
        }
        const expires = String(time + photoSeconds * 1000);
        const members = (await listChanges(db)).map(
          ({ id, selfie_object_key, ...member }) => {
            if (member.change === "removed" || !selfie_object_key)
              return member;
            const url = new URL(`${path}/photo`, options.origin);
            url.search = new URLSearchParams({
              id,
              expires,
              signature: signed(
                options.secret,
                ["photo", expires, id].join("\n"),
              ),
            }).toString();
            return {
              ...member,
              photo: { url: url.toString(), expires_in: photoSeconds },
            };
          },
        );
        return { ok: true, members };
      };
    routes.get(`${path}/health`, verify("health"));
    routes.get(`${path}/changes`, verify("changes"));
    routes.post(path, { bodyLimit: maxBody }, verify("callback"));
    routes.get<{
      Querystring: { id?: string; expires?: string; signature?: string };
    }>(`${path}/photo`, async (req, reply) => {
      const { id, expires, signature } = req.query;
      if (
        !options.token ||
        !options.secret ||
        req.method !== "GET" ||
        !id ||
        !DOOR_SYNC_UUID.test(id) ||
        !expires ||
        !/^\d{13}$/.test(expires) ||
        Number(expires) <= now() ||
        !signature ||
        !/^[a-f0-9]{64}$/.test(signature) ||
        !equal(
          signature,
          signed(options.secret, ["photo", expires, id].join("\n")),
        )
      )
        return reply.code(401).send(unauthorized);
      try {
        const key = await presenceContext(
          db,
          "door",
          false,
          async (c) =>
            (
              await c.query<{ selfie_object_key: string | null }>(
                "SELECT selfie_object_key FROM app.presence_people WHERE tenant_id=$1 AND id=$2",
                [presenceTenant, id],
              )
            ).rows[0]?.selfie_object_key,
        );
        if (!key) return reply.code(404).send();
        const bytes = await presenceObjects(
          process.env.PRESENCE_ONBOARDING_SELFIE_BUCKET,
        ).get(key);
        if (!bytes) return reply.code(404).send();
        return reply
          .type("image/jpeg")
          .header("x-content-type-options", "nosniff")
          .send(bytes);
      } catch {
        return reply.code(503).send(unavailable);
      }
    });
  });
}
