import { randomUUID, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { denied, hash } from "../../packages/auth/index.ts";
import { secret, transaction } from "../../packages/database/index.ts";
import {
  adminBase,
  adminContext,
  found,
  idParam,
  required,
  tenantId,
  text,
  type AdminContext,
} from "./operations.ts";
import { compute, type BancoEntryLike } from "./banco/calc.ts";
import { hasOpenShift, planClock, type ClockAction } from "./banco/clock.ts";
import {
  clockedIn,
  faceEntradaEntry,
  nextEntradaSlot,
} from "./banco/faceClock.ts";
import { placePunch, type PunchEntryInput } from "./banco/punch.ts";
import { nowInTz, TZ } from "./banco/tz.ts";

type Database = pg.PoolClient;
type Actor = { type: "admin" | "bot" | "face"; member?: string };
const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9-]{1,40}$/);
const slugParam = z.object({ slug: slugSchema });
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const direction = z.enum(["in", "out"]);
const target = z.number().int().min(0).max(1440);
const entryDate = z.iso.date().refine((value) => {
  const years = Number(value.slice(0, 4)) - new Date().getUTCFullYear();
  return years >= -25 && years <= 1;
});
const personColumns =
  'slug,name,daily_target_minutes AS "dailyTargetMinutes",start_date::text AS "startDate"';
const slots =
  "left(entrada1::text,5) AS entrada1,left(saida1::text,5) AS saida1,left(entrada2::text,5) AS entrada2,left(saida2::text,5) AS saida2";
const entryColumns = `id,entry_date::text AS entry_date,${slots},obs,pay_minutes,
  trunc(extract(epoch FROM updated_at)*1000)::float8 AS updated_at`;
type Person = {
  slug: string;
  name: string;
  dailyTargetMinutes: number;
  startDate: string;
};
type Entry = BancoEntryLike & { id: string; updated_at: number };

async function lock(c: Database, key: string) {
  await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    `banco:${tenantId}:${key}`,
  ]);
}
async function person(c: Database, slug: string) {
  return found(
    (
      await c.query<Person>(
        `SELECT ${personColumns} FROM app.banco_people WHERE tenant_id=$1 AND slug=$2`,
        [tenantId, slug],
      )
    ).rows[0],
  );
}
async function entries(c: Database, slug: string, date: string | null = null) {
  return (
    await c.query<Entry>(
      `SELECT ${entryColumns} FROM app.banco_entries WHERE tenant_id=$1 AND person_slug=$2 AND ($3::date IS NULL OR entry_date=$3)
    ORDER BY entry_date`,
      [tenantId, slug, date],
    )
  ).rows;
}
async function audit(
  c: Database,
  actor: Actor,
  slug: string,
  action: string,
  summary: string,
  date?: string,
  before?: object | null,
  after?: object | null,
) {
  await c.query(
    "INSERT INTO app.banco_audits(id,tenant_id,person_slug,action,actor_type,actor_member_id,entry_date,summary,before,after,at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now())",
    [
      randomUUID(),
      tenantId,
      slug,
      action,
      actor.type,
      actor.member ?? null,
      date ?? null,
      summary,
      before ?? null,
      after ?? null,
    ],
  );
}
async function save(
  c: Database,
  actor: Actor,
  slug: string,
  action: string,
  summary: string,
  input: PunchEntryInput,
  before: Entry | undefined,
) {
  const after = found(
    (
      await c.query<Entry>(
        `INSERT INTO app.banco_entries(id,tenant_id,person_slug,entry_date,entrada1,saida1,entrada2,saida2,obs,pay_minutes,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now(),now()) ON CONFLICT(tenant_id,person_slug,entry_date) DO UPDATE
    SET entrada1=excluded.entrada1,saida1=excluded.saida1,entrada2=excluded.entrada2,saida2=excluded.saida2,
    obs=excluded.obs,pay_minutes=excluded.pay_minutes,
    updated_at=greatest(clock_timestamp(),banco_entries.updated_at+interval '1 millisecond') RETURNING ${entryColumns}`,
        [
          randomUUID(),
          tenantId,
          slug,
          input.entry_date,
          input.entrada1,
          input.saida1,
          input.entrada2,
          input.saida2,
          input.obs,
          input.pay_minutes,
        ],
      )
    ).rows[0],
  );
  await audit(c, actor, slug, action, summary, input.entry_date, before, after);
  return after;
}
const clock = async (
  c: Database,
  actor: Actor,
  slug: string,
  action: ClockAction,
  note?: string,
) => {
  await lock(c, slug);
  await person(c, slug);
  const now = nowInTz();
  const history = await entries(c, slug);
  const result = planClock(history, action, now, note);
  if (!result.ok) return result;
  const row = await save(
    c,
    actor,
    slug,
    "clock",
    `Clock ${action} at ${result.time}`,
    result.entry,
    history.find((e) => e.entry_date === result.entry.entry_date),
  );
  return {
    ok: true as const,
    slug,
    action,
    time: result.time,
    entry: actor.type === "bot" ? punches(row, row.entry_date) : row,
  };
};
function punches(row: Entry | undefined, date: string) {
  return {
    entry_date: date,
    entrada1: row?.entrada1 ?? null,
    saida1: row?.saida1 ?? null,
    entrada2: row?.entrada2 ?? null,
    saida2: row?.saida2 ?? null,
  };
}
const admin = ({ member }: AdminContext): Actor => ({ type: "admin", member });
function configured(name: string) {
  return process.env[name] || process.env[name + "_FILE"] ? secret(name) : "";
}
function slugs(name: string) {
  return new Set(
    configured(name)
      .split(/[\s,]+/)
      .map((s) => s.toLowerCase())
      .filter(Boolean),
  );
}
async function recordFaceClock(
  c: Database,
  actor: Actor,
  slug: string,
  day: string,
  value: string,
  retry = false,
) {
  await lock(c, slug);
  if (
    !(
      await c.query(
        "SELECT 1 FROM app.banco_people WHERE tenant_id=$1 AND slug=$2",
        [tenantId, slug],
      )
    ).rowCount
  )
    return "missing" as const;
  const [before] = await entries(c, slug, day);
  const slot = nextEntradaSlot(before);
  if (!slot || clockedIn(before)) return "duplicate" as const;
  if (
    retry &&
    slot === "entrada2" &&
    before?.saida1 &&
    (value <= before.saida1 ||
      (before.entrada1 !== null && before.entrada1 > before.saida1))
  )
    return "duplicate" as const;
  await save(
    c,
    actor,
    slug,
    "face_clock",
    `Face clock in at ${value}`,
    faceEntradaEntry(before, slot, value, day),
    before,
  );
  return "ok" as const;
}

export async function retryBancoFaceClock(
  ctx: AdminContext,
  slug: string,
  day: string,
  value: string,
) {
  if (!slugs("BANCO_FACE_SLUGS").has(slug)) return "blocked" as const;
  return recordFaceClock(ctx.c, admin(ctx), slug, day, value, true);
}
const service = async (
  db: pg.Pool,
  req: FastifyRequest,
  reply: FastifyReply,
  type: "bot" | "face",
  run: (c: Database) => Promise<unknown>,
) => {
  const key = configured(type === "bot" ? "BANCO_BOT_KEY" : "BANCO_FACE_KEY");
  if (key.length < 16)
    return reply.code(503).send({ ok: false, error: "Not configured" });
  const supplied = req.headers[`x-${type}-key`];
  const auth = req.headers.authorization;
  const token = (
    typeof supplied === "string" ? supplied : auth?.match(/^Bearer (.+)$/i)?.[1]
  )?.trim();
  const good =
    !!token &&
    token.length <= 1024 &&
    timingSafeEqual(
      Buffer.from(hash(token), "hex"),
      Buffer.from(hash(key), "hex"),
    );
  const result = await transaction(db, async (c) => {
    await c.query(
      "SELECT set_config('fv.tenant',$1,true),set_config('fv.banco_scope',$2,true)",
      [tenantId, type],
    );
    const rateKey = good ? "global" : hash(req.ip);
    const scope = `${type}-${good ? "rate" : "auth"}`;
    await lock(c, `rate:${scope}:${rateKey}`);
    const { rows } = await c.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM app.banco_auth_attempts
      WHERE tenant_id=$1 AND scope=$2 AND key=$3 AND at>now()-interval '1 minute'`,
      [tenantId, scope, rateKey],
    );
    if (rows[0]!.count >= (good ? 60 : 10)) return 429;
    await c.query(
      "INSERT INTO app.banco_auth_attempts(id,tenant_id,scope,key,success,at) VALUES($1,$2,$3,$4,$5,now())",
      [randomUUID(), tenantId, scope, rateKey, good],
    );
    return good ? 200 : 401;
  });
  if (result !== 200)
    return reply.code(result).send({
      ok: false,
      error: result === 401 ? "Unauthorized" : "Rate limited",
    });
  return transaction(db, async (c) => {
    await c.query(
      "SELECT set_config('fv.tenant',$1,true),set_config('fv.banco_scope',$2,true),set_config('fv.banco_verified','1',true)",
      [tenantId, type],
    );
    return run(c);
  });
};
export function registerBancoRoutes(app: FastifyInstance, db: pg.Pool) {
  const route = (
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    run: (
      ctx: AdminContext,
      req: FastifyRequest,
      reply: FastifyReply,
    ) => Promise<unknown>,
  ) =>
    app.route({
      method,
      url: adminBase + "/banco" + path,
      handler: (req, reply) =>
        adminContext(db, req, (ctx) => run(ctx, req, reply)),
    });
  route("GET", "/people", async ({ c }) => {
    const people = (
      await c.query<Person>(
        `SELECT ${personColumns} FROM app.banco_people WHERE tenant_id=$1 ORDER BY name,slug`,
        [tenantId],
      )
    ).rows;
    const now = nowInTz();
    return {
      people: await Promise.all(
        people.map(async (p) => {
          const history = await entries(c, p.slug);
          const data = compute({
            entries: history,
            targetMinutes: p.dailyTargetMinutes,
            startDate: p.startDate,
            today: now.date,
          });
          return {
            ...p,
            balance_minutes: data.balance,
            total_pay_minutes: data.totalPay,
            open_days: data.openDays,
            inconsistent_days: data.inconsistentDays,
            entry_count: history.length,
            open_shift: hasOpenShift(history, now),
          };
        }),
      ),
    };
  });
  route("POST", "/people", async (ctx, req) => {
    const input = z
      .object({
        slug: slugSchema,
        name: required(180),
        dailyTargetMinutes: target,
        startDate: entryDate,
        createOnly: z.boolean().default(true),
      })
      .strict()
      .parse(req.body);
    await lock(ctx.c, input.slug);
    const before = (
      await ctx.c.query<Person>(
        `SELECT ${personColumns} FROM app.banco_people WHERE tenant_id=$1 AND slug=$2`,
        [tenantId, input.slug],
      )
    ).rows[0];
    if (before && input.createOnly) denied(409);
    const next = (
      await ctx.c.query<Person>(
        `INSERT INTO app.banco_people(id,tenant_id,slug,name,daily_target_minutes,start_date,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,now(),now()) ON CONFLICT(tenant_id,slug) DO UPDATE SET name=excluded.name,
      daily_target_minutes=excluded.daily_target_minutes,start_date=excluded.start_date,updated_at=now() RETURNING ${personColumns}`,
        [
          randomUUID(),
          tenantId,
          input.slug,
          input.name,
          input.dailyTargetMinutes,
          input.startDate,
        ],
      )
    ).rows[0];
    await audit(
      ctx.c,
      admin(ctx),
      input.slug,
      "upsert_person",
      "Updated staff person",
      undefined,
      before,
      next,
    );
    return { person: next };
  });
  route("GET", "/people/:slug", async ({ c }, req) => {
    const { slug } = slugParam.parse(req.params);
    const p = await person(c, slug);
    const history = await entries(c, slug);
    const now = nowInTz();
    const audits = (
      await c.query(
        `SELECT id,action,actor_type AS "actorType",coalesce(actor_member_id::text,actor_type) AS "actorLabel",
      entry_date::text AS "entryDate",summary,at FROM app.banco_audits WHERE tenant_id=$1 AND person_slug=$2 ORDER BY at DESC LIMIT 50`,
        [tenantId, slug],
      )
    ).rows;
    return {
      person: p,
      today: now.date,
      now: now.time,
      open_shift: hasOpenShift(history, now),
      data: compute({
        entries: history,
        targetMinutes: p.dailyTargetMinutes,
        startDate: p.startDate,
        today: now.date,
      }),
      audits,
    };
  });
  const base = "/people/:slug";
  route("POST", base + "/clock", async (ctx, req, reply) => {
    const { slug } = slugParam.parse(req.params);
    const { action } = z.object({ action: direction }).strict().parse(req.body);
    const result = await clock(ctx.c, admin(ctx), slug, action);
    if (!result.ok) reply.code(result.status);
    return result;
  });
  route("POST", base + "/punch", async (ctx, req, reply) => {
    const { slug } = slugParam.parse(req.params);
    const fields = z.object({
      entryDate: entryDate.optional(),
      entry_date: entryDate.optional(),
      time,
      kind: direction,
    });
    const dateFields = fields
      .pick({ entryDate: true, entry_date: true })
      .safeParse(req.body);
    const parsed = fields.parse(
      dateFields.success &&
        (dateFields.data.entryDate || dateFields.data.entry_date)
        ? req.body
        : req.query,
    );
    const input = {
      entry_date: entryDate.parse(parsed.entryDate ?? parsed.entry_date),
      time: parsed.time,
      kind: parsed.kind,
    };
    await lock(ctx.c, slug);
    await person(ctx.c, slug);
    const [before] = await entries(ctx.c, slug, input.entry_date);
    const planned = placePunch(before, input);
    if (!planned.ok) {
      reply.code(planned.status);
      return planned;
    }
    if (planned.duplicate) return { ok: true, duplicate: true, entry: before };
    return {
      ok: true,
      duplicate: false,
      entry: await save(
        ctx.c,
        admin(ctx),
        slug,
        "punch",
        `Punch ${input.kind} at ${input.time}`,
        planned.entry,
        before,
      ),
    };
  });
  for (const method of ["PUT", "POST"] as const)
    route(method, base + "/entry", async (ctx, req) => {
      const { slug } = slugParam.parse(req.params);
      const input = z
        .object({
          entryDate: entryDate.optional(),
          entry_date: entryDate.optional(),
          entrada1: time.nullable().default(null),
          saida1: time.nullable().default(null),
          entrada2: time.nullable().default(null),
          saida2: time.nullable().default(null),
          obs: text(1000).default(""),
          pay_minutes: z.number().int().min(0).max(1440).default(0),
          payMinutes: z.number().int().min(0).max(1440).optional(),
          expectedUpdatedAt: z.number().int().nullable().optional(),
          expected_updated_at: z.number().int().nullable().optional(),
        })
        .parse(req.body);
      await lock(ctx.c, slug);
      await person(ctx.c, slug);
      const date = entryDate.parse(input.entryDate ?? input.entry_date);
      const [before] = await entries(ctx.c, slug, date);
      const expected =
        input.expectedUpdatedAt !== undefined
          ? input.expectedUpdatedAt
          : input.expected_updated_at;
      if (expected !== undefined && expected !== (before?.updated_at ?? null))
        denied(409);
      return {
        ok: true,
        entry: await save(
          ctx.c,
          admin(ctx),
          slug,
          "upsert_entry",
          "Edited entry",
          {
            ...input,
            entry_date: date,
            pay_minutes: input.payMinutes ?? input.pay_minutes,
          },
          before,
        ),
      };
    });
  route("DELETE", base + "/entry/:id", async (ctx, req) => {
    const { slug, id } = slugParam.merge(idParam).parse(req.params);
    await lock(ctx.c, slug);
    await person(ctx.c, slug);
    const { rows } = await ctx.c.query<Entry>(
      `DELETE FROM app.banco_entries WHERE tenant_id=$1 AND person_slug=$2 AND id=$3 RETURNING ${entryColumns}`,
      [tenantId, slug, id],
    );
    if (rows[0])
      await audit(
        ctx.c,
        admin(ctx),
        slug,
        "delete_entry",
        "Deleted entry",
        rows[0].entry_date,
        rows[0],
      );
    return { ok: true, deleted: !!rows[0] };
  });
  for (const method of ["PATCH", "POST"] as const)
    route(method, base + "/settings", async (ctx, req) => {
      const { slug } = slugParam.parse(req.params);
      const input = z
        .object({
          dailyTargetMinutes: target.optional(),
          startDate: entryDate.optional(),
        })
        .strict()
        .parse(req.body);
      if (input.dailyTargetMinutes === undefined && !input.startDate)
        denied(400);
      await lock(ctx.c, slug);
      const before = await person(ctx.c, slug);
      const next = (
        await ctx.c.query<Person>(
          `UPDATE app.banco_people SET daily_target_minutes=coalesce($3,daily_target_minutes),
      start_date=coalesce($4,start_date),updated_at=now() WHERE tenant_id=$1 AND slug=$2 RETURNING ${personColumns}`,
          [
            tenantId,
            slug,
            input.dailyTargetMinutes ?? null,
            input.startDate ?? null,
          ],
        )
      ).rows[0];
      await audit(
        ctx.c,
        admin(ctx),
        slug,
        "update_settings",
        "Updated staff settings",
        undefined,
        before,
        next,
      );
      return { ok: true, person: next };
    });
  app.get("/api/bot/status", (req, reply) =>
    service(db, req, reply, "bot", async (c) => {
      const { slug } = slugParam.parse(req.query);
      if (!slugs("BANCO_BOT_SLUGS").has(slug)) denied(403);
      const p = await person(c, slug);
      const history = await entries(c, slug);
      const now = nowInTz();
      return {
        ok: true,
        slug,
        now: { date: now.date, time: now.time, tz: TZ },
        today: punches(
          history.find((e) => e.entry_date === now.date),
          now.date,
        ),
        open_shift: hasOpenShift(history, now),
        balance_minutes: compute({
          entries: history,
          targetMinutes: p.dailyTargetMinutes,
          startDate: p.startDate,
          today: now.date,
        }).balance,
        daily_target_minutes: p.dailyTargetMinutes,
      };
    }),
  );
  app.post("/api/bot/clock", (req, reply) =>
    service(db, req, reply, "bot", async (c) => {
      const { slug, action, note } = slugParam
        .extend({ action: direction, note: text(140).optional() })
        .parse(req.body);
      if (!slugs("BANCO_BOT_SLUGS").has(slug)) denied(403);
      const result = await clock(c, { type: "bot" }, slug, action, note);
      if (result.ok) return result;
      reply.code(result.status);
      return { ok: false, error: result.error };
    }),
  );
  app.post("/api/face/clock", (req, reply) =>
    service(db, req, reply, "face", async (c) => {
      const input = slugParam
        .extend({
          action: z.string().optional(),
          date: entryDate.optional(),
          at: time.optional(),
        })
        .safeParse(req.body);
      if (!input.success) {
        reply.code(422);
        return { ok: false, error: "when" };
      }
      const { slug, action = "in", date, at } = input.data;
      if (action !== "in") {
        reply.code(422);
        return { ok: false, error: "action" };
      }
      if (!slugs("BANCO_FACE_SLUGS").has(slug)) {
        reply.code(403);
        return { ok: false, error: "slug" };
      }
      const now = nowInTz();
      const day = date ?? now.date,
        value = at ?? now.time;
      const result = await recordFaceClock(
        c,
        { type: "face" },
        slug,
        day,
        value,
      );
      if (result === "missing") denied(404);
      if (result === "duplicate") {
        reply.code(409);
        return { ok: true, duplicate: true };
      }
      reply.code(201);
      return { ok: true, slug, action, at: value, date: day, time: value };
    }),
  );
}
