import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { header, rawBodies, unavailable } from "./protocol.ts";
import {
  nameKey,
  presenceContext,
  presenceTenant,
  publicId,
  type Person,
} from "./store.ts";
import {
  MAX_STRIPE_BODY,
  eventTypeOf,
  parseInvoicePaidPayload,
  parseSubscriptionPayload,
  readPriceTierMap,
  stripeSignatureOk,
  type PresenceStripeInvoiceInput,
  type PresenceStripeStore,
} from "./stripe-body.ts";

type StripePerson = Person & {
  admission_status: string | null;
  tier: string | null;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  membership_starts_at: Date | null;
  membership_ends_at: Date | null;
  door_confirmed_at: Date | null;
  selfie_object_key: string | null;
};

async function spent(c: pg.PoolClient, event: string) {
  return Boolean(
    (
      await c.query(
        "SELECT 1 FROM app.presence_admission_stripe_events WHERE tenant_id=$1 AND event_id=$2",
        [presenceTenant, event],
      )
    ).rowCount,
  );
}

async function receipt(
  c: pg.PoolClient,
  event: string,
  person?: string,
  price?: string,
  subscriptionEvent?: {
    subscriptionId: string;
    eventCreated: number;
    deleted?: boolean;
  },
) {
  await c.query(
    `INSERT INTO app.presence_admission_stripe_events
     (id,tenant_id,event_id,person_ref,price_id,received_at,stripe_subscription_id,stripe_created_at,subscription_deleted)
     VALUES ($1,$2,$3,$4,$5,now(),$6,to_timestamp($7),$8)`,
    [
      randomUUID(),
      presenceTenant,
      event,
      person,
      price,
      subscriptionEvent?.subscriptionId,
      subscriptionEvent?.eventCreated,
      subscriptionEvent?.deleted ?? false,
    ],
  );
}

async function audit(
  c: pg.PoolClient,
  action: string,
  ref: string,
  from?: string | null,
  to?: string | null,
) {
  await c.query(
    `INSERT INTO app.presence_admission_audits (id,tenant_id,at,actor,action,person_ref,from_status,to_status)
     VALUES ($1,$2,now(),'stripe',$3,$4,$5,$6)`,
    [randomUUID(), presenceTenant, action, ref, from, to],
  );
}

async function invoice(c: pg.PoolClient, input: PresenceStripeInvoiceInput) {
  if (await spent(c, input.eventId)) return { outcome: "duplicate" as const };
  const found = (
    await c.query<StripePerson & { matched_email: boolean }>(
      `SELECT p.id,p.source_uuid,p.kind,p.admission_status,p.tier,p.stripe_customer_id,p.stripe_subscription_id,p.membership_ends_at,p.facial_id,
       p.door_confirmed_at,p.selfie_object_key,
       (coalesce(lower(p.email)=$3,false) OR EXISTS (
        SELECT 1 FROM app.presence_person_emails e WHERE e.tenant_id=p.tenant_id AND e.person_id=p.id AND lower(e.email)=$3
       )) AS matched_email FROM app.presence_people p WHERE p.tenant_id=$1 AND (
         p.stripe_customer_id=$2 OR lower(p.email)=$3 OR EXISTS (
          SELECT 1 FROM app.presence_person_emails e WHERE e.tenant_id=p.tenant_id AND e.person_id=p.id AND lower(e.email)=$3
       )) FOR UPDATE OF p`,
      [presenceTenant, input.customerId, input.email],
    )
  ).rows;
  const customers = found.filter(
    (person) => person.stripe_customer_id === input.customerId,
  );
  const memberEmails = found.filter(
    (person) =>
      person.matched_email && ["member", "staff"].includes(person.kind),
  );
  const guests = found.filter(
    (person) => person.matched_email && person.kind === "guest",
  );
  let person: StripePerson | undefined =
    customers[0] ?? memberEmails[0] ?? guests[0];
  let problem: string | undefined;
  if (
    customers.length > 1 ||
    memberEmails.length > 1 ||
    (customers[0] &&
      memberEmails[0] &&
      customers[0].id !== memberEmails[0].id) ||
    (!customers.length && !memberEmails.length && guests.length > 1)
  ) {
    person = undefined;
    problem = "ambiguous_match";
  } else if (person) {
    problem = !["member", "staff"].includes(person.kind)
      ? "not_member"
      : input.customerId &&
          person.stripe_customer_id &&
          input.customerId !== person.stripe_customer_id
        ? "id_mismatch"
        : !input.tier
          ? "unknown_price"
          : person.tier && person.tier !== input.tier
            ? "tier_mismatch"
            : undefined;
  } else if (!input.tier || (!input.customerId && !input.email))
    problem = "unknown_person";
  else if (
    !input.name ||
    (
      await c.query(
        "SELECT 1 FROM app.presence_people WHERE tenant_id=$1 AND name_key=$2 LIMIT 1",
        [presenceTenant, nameKey(input.name)],
      )
    ).rowCount
  )
    problem = "ambiguous_match";

  if (problem) {
    await receipt(c, input.eventId, person && publicId(person), input.priceId);
    const created = await c.query(
      `INSERT INTO app.presence_admission_exceptions (id,tenant_id,person_id,reason,opened_at,stripe_event_id,stripe_customer_id)
       SELECT $1,$2,$3,$4,now(),$5,$6 WHERE NOT EXISTS (
         SELECT 1 FROM app.presence_admission_exceptions WHERE tenant_id=$2 AND reason=$4 AND resolved_at IS NULL
         AND (($3::uuid IS NOT NULL AND person_id=$3) OR ($3::uuid IS NULL AND $6::text IS NOT NULL AND stripe_customer_id=$6))
       )`,
      [
        randomUUID(),
        presenceTenant,
        person?.id,
        problem,
        input.eventId,
        input.customerId,
      ],
    );
    if (person && created.rowCount)
      await audit(c, "exception_opened", publicId(person));
    return { outcome: "recorded" as const };
  }
  const id = person?.id ?? randomUUID();
  const ref = person ? publicId(person) : id;
  if (!person)
    await c.query(
      `INSERT INTO app.presence_people (id,tenant_id,source_uuid,name,name_key,kind,active,admission_status,registration_origin,email)
     VALUES ($1,$2,$1::uuid::text,$3,$4,'member',false,'pending_payment','stripe',$5)`,
      [id, presenceTenant, input.name, nameKey(input.name!), input.email],
    );
  const validPeriod =
    input.periodStart !== undefined &&
    input.periodEnd !== undefined &&
    input.periodStart < input.periodEnd;
  const start = validPeriod ? new Date(input.periodStart!) : null;
  const end = validPeriod ? new Date(input.periodEnd!) : null;
  const keepTerm = Boolean(
    end && person?.membership_ends_at && end < person.membership_ends_at,
  );
  const keepSubscription = keepTerm || person?.kind === "staff";
  const advance =
    !person ||
    (person.kind === "member" && person.admission_status === "pending_payment");
  const now = Date.now();
  const expired =
    person?.kind === "member" && person.admission_status === "access_expired";
  await receipt(c, input.eventId, ref, input.priceId);
  if (
    expired &&
    (
      await c.query(
        `SELECT 1 FROM app.presence_admission_stripe_events
       WHERE tenant_id=$1 AND stripe_subscription_id IN ($2,$3)
         AND subscription_deleted AND stripe_created_at IS NOT NULL
         AND ($4::double precision IS NULL OR stripe_created_at>=to_timestamp($4)) LIMIT 1`,
        [
          presenceTenant,
          person?.stripe_subscription_id,
          input.subscriptionId,
          input.eventCreated,
        ],
      )
    ).rowCount
  )
    return { outcome: "recorded" as const };
  const restore =
    expired &&
    Boolean(start && end && start.getTime() <= now && now < end.getTime()) &&
    (!keepSubscription ||
      !person?.stripe_subscription_id ||
      person.stripe_subscription_id === input.subscriptionId);
  const priorStatus =
    restore && person
      ? (
          await c.query<{ from_status: string | null }>(
            `SELECT from_status FROM app.presence_admission_audits
         WHERE tenant_id=$1 AND person_ref IN ($2,$3) AND action='access_revoked'
           AND to_status='access_expired' AND from_status<>'access_expired'
         ORDER BY at DESC,id DESC LIMIT 1`,
            [presenceTenant, id, ref],
          )
        ).rows[0]?.from_status
      : null;
  const restoreStatus = restore
    ? priorStatus === "pending_payment"
      ? "pending_photo"
      : (priorStatus ??
        (person?.door_confirmed_at && person.facial_id
          ? "access_active"
          : person?.selfie_object_key
            ? "photo_review"
            : "pending_photo"))
    : null;
  await c.query(
    `UPDATE app.presence_people SET payment_eligible=true,membership_source='stripe',updated_at=now(),
       tier=CASE WHEN $10 THEN coalesce(tier,$3) ELSE $3 END,stripe_customer_id=coalesce(stripe_customer_id,$4),
       stripe_subscription_id=CASE WHEN $10 THEN coalesce(stripe_subscription_id,$5) ELSE coalesce($5,stripe_subscription_id) END,
       stripe_price_id=CASE WHEN $10 THEN coalesce(stripe_price_id,$6) ELSE $6 END,
       stripe_event_id=CASE WHEN $10 THEN coalesce(stripe_event_id,$7) ELSE $7 END,
       membership_starts_at=CASE WHEN $11 THEN membership_starts_at ELSE coalesce($8,membership_starts_at) END,
       membership_ends_at=CASE WHEN $11 THEN membership_ends_at ELSE coalesce($9,membership_ends_at) END,
       admission_status=coalesce($14,CASE WHEN $12 THEN 'pending_photo' ELSE admission_status END),
       active=CASE WHEN $14='access_active' THEN true ELSE active END,
       door_revision=door_revision+CASE WHEN $14='access_active' THEN 1 ELSE 0 END,email=coalesce(email,$13)
     WHERE tenant_id=$2 AND id=$1`,
    [
      id,
      presenceTenant,
      input.tier,
      input.customerId,
      input.subscriptionId,
      input.priceId,
      input.eventId,
      start,
      end,
      Boolean(keepSubscription),
      keepTerm,
      advance,
      input.email,
      restoreStatus,
    ],
  );
  if (advance) {
    const invites = await c.query(
      `UPDATE app.presence_onboarding_invites SET email_due=(email_sent_at IS NULL AND email_skipped IS NULL)
       WHERE tenant_id=$1 AND person_id=$2`,
      [presenceTenant, id],
    );
    if (!invites.rowCount)
      await c.query(
        `INSERT INTO app.presence_onboarding_invites (id,tenant_id,person_id,created_at,email_due)
       VALUES ($1,$2,$3,now(),true)`,
        [randomUUID(), presenceTenant, id],
      );
  }
  if (restoreStatus) {
    const face = person?.facial_id;
    if (
      restoreStatus === "access_active" &&
      face &&
      face === face.trim() &&
      face.length <= 60
    ) {
      await c.query(
        `UPDATE app.presence_door_access_jobs SET status='done',updated_at=now()
         WHERE tenant_id=$1 AND person_id=$2 AND status='pending'`,
        [presenceTenant, id],
      );
      await c.query(
        `INSERT INTO app.presence_door_access_jobs (id,tenant_id,person_id,change,status,facial_id)
         VALUES ($1,$2,$3,'restored','pending',$4)`,
        [randomUUID(), presenceTenant, id, face],
      );
    }
    await audit(c, "status_change", ref, "access_expired", restoreStatus);
  }
  await audit(
    c,
    "payment_recorded",
    ref,
    advance ? "pending_payment" : null,
    advance ? "pending_photo" : null,
  );
  await queueLumaGrant(c, id, restore);
  return { outcome: "recorded" as const };
}

export async function queueLumaGrant(
  c: pg.PoolClient,
  personId: string,
  restore = false,
) {
  if (restore)
    await c.query(
      `UPDATE app.presence_luma_grants g SET tier=p.tier,status='pending',attempts=0,
       updated_at=now(),luma_membership_id=NULL,http_status=NULL
     FROM app.presence_people p WHERE (g.tenant_id,g.person_id)=(p.tenant_id,p.id)
       AND p.tenant_id=$1 AND p.id=$2 AND (g.status='revoked' OR EXISTS (
         SELECT 1 FROM app.presence_luma_revokes r
         WHERE (r.tenant_id,r.person_id)=(g.tenant_id,g.person_id) AND r.status='pending'
       ))
       AND p.kind='member' AND p.payment_eligible AND p.onboarding_step='done'
       AND p.tier IN ('nomadic','residence','fellow')`,
      [presenceTenant, personId],
    );
  await c.query(
    `INSERT INTO app.presence_luma_grants (id,tenant_id,person_id,tier,status,attempts,updated_at)
     SELECT $1,tenant_id,id,tier,'pending',0,now() FROM app.presence_people p
     WHERE tenant_id=$2 AND id=$3 AND kind='member' AND payment_eligible AND onboarding_step='done'
       AND tier IN ('nomadic','residence','fellow') AND NOT EXISTS (
         SELECT 1 FROM app.presence_luma_grants g WHERE g.tenant_id=p.tenant_id AND g.person_id=p.id
       )`,
    [randomUUID(), presenceTenant, personId],
  );
}

function subscription(
  db: pg.Pool,
  input: { eventId: string; subscriptionId: string; eventCreated: number },
  period?: { start?: number; end: number },
) {
  return presenceContext(db, "stripe", true, async (c) => {
    if (await spent(c, input.eventId)) return { outcome: "duplicate" as const };
    const people = (
      await c.query<StripePerson>(
        `SELECT id,source_uuid,admission_status,facial_id,membership_starts_at,membership_ends_at
       FROM app.presence_people WHERE tenant_id=$1 AND kind='member' AND admission_status IS NOT NULL
       AND stripe_subscription_id=$2 LIMIT 2 FOR UPDATE`,
        [presenceTenant, input.subscriptionId],
      )
    ).rows;
    const [person] = people;
    if (!person || people.length !== 1) {
      if (!period)
        await receipt(c, input.eventId, undefined, undefined, {
          ...input,
          deleted: true,
        });
      return { outcome: "ignored" as const };
    }
    const ref = publicId(person);
    if (period) {
      const start =
        person.membership_starts_at ??
        new Date(period.start ?? period.end - 1000);
      if (period.end <= start.getTime()) return { outcome: "ignored" as const };
      const { subscriptionId, eventCreated } = input;
      const [anchor] = (
        await c.query<{ superseded: boolean }>(
          `SELECT stripe_created_at>=to_timestamp($3) AS superseded
           FROM app.presence_admission_stripe_events
           WHERE tenant_id=$1 AND stripe_subscription_id=$2 AND stripe_created_at IS NOT NULL
           ORDER BY stripe_created_at DESC LIMIT 1`,
          [presenceTenant, subscriptionId, eventCreated],
        )
      ).rows;
      const superseded =
        anchor?.superseded === true ||
        (period.start !== undefined &&
          period.start < start.getTime() &&
          person.membership_ends_at !== null &&
          period.end < person.membership_ends_at.getTime());
      await receipt(
        c,
        input.eventId,
        ref,
        undefined,
        superseded ? undefined : { subscriptionId, eventCreated },
      );
      if (superseded) return { outcome: "recorded" as const };
      await c.query(
        `UPDATE app.presence_people SET membership_starts_at=$3,membership_ends_at=$4,updated_at=now()
         WHERE tenant_id=$1 AND id=$2`,
        [presenceTenant, person.id, start, new Date(period.end)],
      );
    } else {
      await receipt(c, input.eventId, ref, undefined, {
        ...input,
        deleted: true,
      });
      const expires = person.admission_status !== "access_expired";
      await c.query(
        `UPDATE app.presence_people SET membership_starts_at=CASE WHEN membership_starts_at<now() THEN membership_starts_at ELSE now()-interval '1 second' END,
           membership_ends_at=least(membership_ends_at,now()), admission_status='access_expired',
           active=CASE WHEN $3 THEN false ELSE active END,updated_at=now() WHERE tenant_id=$1 AND id=$2`,
        [presenceTenant, person.id, expires],
      );
      if (expires) {
        await audit(
          c,
          "access_revoked",
          ref,
          person.admission_status,
          "access_expired",
        );
      }
      await c.query(
        `WITH existing AS (
             SELECT id FROM app.presence_luma_revokes WHERE tenant_id=$2 AND person_id=$3 ORDER BY updated_at DESC,id DESC LIMIT 1
           ), renewed AS (
             UPDATE app.presence_luma_revokes SET status='pending',attempts=0,http_status=NULL,
               last_error=NULL,next_attempt_at=NULL,updated_at=now() WHERE id IN (SELECT id FROM existing)
               AND NOT (status='pending' AND attempts>0 AND next_attempt_at IS NOT NULL
                 AND next_attempt_at>now() AND updated_at>now()-interval '2 minutes')
           )
           INSERT INTO app.presence_luma_revokes (id,tenant_id,person_id,status,attempts,updated_at)
           SELECT $1,$2,$3,'pending',0,now() WHERE NOT EXISTS (SELECT 1 FROM existing)`,
        [randomUUID(), presenceTenant, person.id],
      );
      if (expires) {
        const face = person.facial_id;
        if (face && face === face.trim() && face.length <= 60)
          await c.query(
            `WITH existing AS (
             SELECT id FROM app.presence_door_access_jobs WHERE tenant_id=$2 AND person_id=$3 ORDER BY updated_at DESC LIMIT 1
           ), renewed AS (
             UPDATE app.presence_door_access_jobs SET change='removed',status='pending',facial_id=$4,updated_at=now()
               WHERE id IN (SELECT id FROM existing)
           )
           INSERT INTO app.presence_door_access_jobs (id,tenant_id,person_id,change,status,facial_id,updated_at)
           SELECT $1,$2,$3,'removed','pending',$4,now() WHERE NOT EXISTS (SELECT 1 FROM existing)`,
            [randomUUID(), presenceTenant, person.id, face],
          );
      }
    }
    return { outcome: "recorded" as const };
  });
}

export function presenceStripeStore(db: pg.Pool): PresenceStripeStore {
  return {
    recordInvoicePaid: (input) =>
      presenceContext(db, "stripe", true, (c) => invoice(c, input)),
    recordSubscriptionUpdated: (input) =>
      subscription(db, input, {
        start: input.periodStart,
        end: input.periodEnd,
      }),
    recordSubscriptionDeleted: (input) => subscription(db, input),
  };
}

export function registerPresenceStripe(
  app: FastifyInstance,
  options: {
    secret: string;
    origin: string;
    priceTierMap?: string;
    store: PresenceStripeStore;
    now?: () => number;
  },
) {
  app.register(async (routes) => {
    rawBodies(routes);
    routes.setErrorHandler((error: { code?: string }, _req, reply) =>
      error.code === "FST_ERR_CTP_BODY_TOO_LARGE"
        ? reply.code(400).send({ ok: false, error: "payload too large" })
        : reply.code(500).send(unavailable),
    );
    routes.post(
      "/api/presence/stripe/webhook",
      {
        bodyLimit: MAX_STRIPE_BODY,
        onRequest: async (req, reply) => {
          if (req.host !== new URL(options.origin).host)
            return reply.code(404).send();
        },
      },
      async (req, reply) => {
        const invalid = { ok: false, error: "invalid payload" };
        if (!options.secret) return reply.code(500).send(unavailable);
        const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        if (
          !stripeSignatureOk(
            raw,
            header(req, "stripe-signature"),
            options.secret,
            options.now?.(),
          )
        )
          return reply
            .code(400)
            .send({ ok: false, error: "invalid signature" });
        let event: unknown;
        try {
          event = JSON.parse(raw.toString("utf8"));
        } catch {
          return reply.code(400).send(invalid);
        }
        const type = eventTypeOf(event);
        if (!type) return reply.code(400).send(invalid);
        if (type === "invoice.payment_failed") return { ok: true };
        const result = (() => {
          if (type === "invoice.paid") {
            const map = readPriceTierMap(options.priceTierMap);
            if (!map) return reply.code(500).send(unavailable);
            const input = parseInvoicePaidPayload(event, map);
            if (!input) return reply.code(400).send(invalid);
            return options.store.recordInvoicePaid(input);
          }
          if (
            type !== "customer.subscription.updated" &&
            type !== "customer.subscription.deleted"
          )
            return undefined;
          const parsed = parseSubscriptionPayload(event);
          if (parsed.kind === "invalid") return reply.code(400).send(invalid);
          if (parsed.kind === "ignored") return undefined;
          if (type === "customer.subscription.deleted") {
            if (parsed.eventCreated === null)
              return reply.code(400).send(invalid);
            return options.store.recordSubscriptionDeleted({
              ...parsed,
              eventCreated: parsed.eventCreated,
            });
          }
          if (
            parsed.period &&
            (!parsed.status || ["active", "trialing"].includes(parsed.status))
          ) {
            if (parsed.eventCreated === null)
              return reply.code(400).send(invalid);
            return options.store.recordSubscriptionUpdated({
              eventId: parsed.eventId,
              eventCreated: parsed.eventCreated,
              subscriptionId: parsed.subscriptionId,
              periodStart: parsed.period.start ?? undefined,
              periodEnd: parsed.period.end,
            });
          }
        })();
        if (reply.sent) return reply;
        const outcome = result && "then" in result ? await result : undefined;
        if (!outcome || outcome.outcome === "ignored")
          return { ok: true, ignored: true };
        return outcome.outcome === "duplicate"
          ? { ok: true, duplicate: true }
          : { ok: true };
      },
    );
  });
}
