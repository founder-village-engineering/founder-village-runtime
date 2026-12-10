import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { denied } from "../../packages/auth/index.ts";
import { crmBase } from "./crm.ts";
import {
  adminContext,
  found,
  idParam,
  required,
  tenantId,
  text,
  type AdminContext,
} from "./operations.ts";
import {
  ATLAS_ANSWERS,
  ATLAS_STATUSES,
  AtlasImportError,
  atlasAnswers,
  atlasDay,
  atlasMeeting,
  atlasScore,
  parseAtlasExport,
  type AtlasRecord,
} from "./atlas-import.ts";

const relationship =
  'status,met_date::text AS "metDate",to_char(scheduled_at,\'YYYY-MM-DD"T"HH24:MI\') AS "scheduledAt",notes,discovery,answers,nps,next_steps AS "nextSteps",source_atlas_id AS "importedFrom",floor(extract(epoch from updated_at)*1000)::bigint::text AS "updatedAt"';
const batch =
  'id AS "importId",file_name AS "fileName",exported_at AS "exportedAt",status,rows,intros,(extract(epoch from created_at)*1000)::float8 AS "createdAt"';
const defaults = {
  status: "not-contacted",
  metDate: null,
  scheduledAt: null,
  notes: "",
  discovery: "",
  answers: Array<string>(ATLAS_ANSWERS).fill(""),
  nps: null,
  nextSteps: "",
  importedFrom: null,
  updatedAt: null,
};
function view(row: Record<string, unknown> | undefined) {
  return row ? { ...row, updatedAt: Number(row.updatedAt) } : defaults;
}
async function audit(
  ctx: AdminContext,
  action: string,
  refs: {
    person?: string;
    intro?: string;
    batch?: string;
    atlasId?: string;
  } = {},
  fields: string[] = [],
) {
  await ctx.c.query(
    "INSERT INTO app.presence_atlas_audits(id,tenant_id,at,actor_member_id,action,person_id,intro_id,import_id,atlas_id,fields) VALUES($1,$2,now(),$3,$4,$5,$6,$7,$8,$9)",
    [
      randomUUID(),
      tenantId,
      ctx.member,
      action,
      refs.person ?? null,
      refs.intro ?? null,
      refs.batch ?? null,
      refs.atlasId ?? null,
      fields,
    ],
  );
}
async function personLock(ctx: AdminContext, id: string) {
  return found(
    (
      await ctx.c.query(
        'SELECT id AS "personId",name,kind,company,active FROM app.presence_people WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
        [tenantId, id],
      )
    ).rows[0],
  );
}
async function save(
  ctx: AdminContext,
  id: string,
  input: Omit<AtlasRecord, "checks"> & {
    nextSteps: string;
    checks?: Record<string, boolean>;
    atlasId?: string;
  },
) {
  return view(
    (
      await ctx.c.query(
        `INSERT INTO app.presence_atlas_relationships(id,tenant_id,person_id,status,met_date,scheduled_at,notes,discovery,answers,nps,next_steps,
    imported_script_checks,source_atlas_id,source_updated_at,created_at,updated_at,updated_by)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,now(),clock_timestamp(),$15)
    ON CONFLICT(tenant_id,person_id) DO UPDATE SET status=excluded.status,met_date=excluded.met_date,scheduled_at=excluded.scheduled_at,
    notes=excluded.notes,discovery=excluded.discovery,answers=excluded.answers,nps=excluded.nps,next_steps=excluded.next_steps,
    imported_script_checks=coalesce(excluded.imported_script_checks,presence_atlas_relationships.imported_script_checks),
    source_atlas_id=coalesce(excluded.source_atlas_id,presence_atlas_relationships.source_atlas_id),
    source_updated_at=coalesce(excluded.source_updated_at,presence_atlas_relationships.source_updated_at),updated_by=excluded.updated_by,
    updated_at=greatest(excluded.updated_at,presence_atlas_relationships.updated_at+interval '1 millisecond')
    RETURNING ${relationship}`,
        [
          randomUUID(),
          tenantId,
          id,
          input.status,
          input.metDate ?? null,
          input.scheduledAt ?? null,
          input.notes,
          input.discovery,
          input.answers,
          input.nps ?? null,
          input.nextSteps,
          input.checks ?? null,
          input.atlasId ?? null,
          input.updated ?? null,
          ctx.member,
        ],
      )
    ).rows[0],
  );
}
async function intros(
  c: pg.PoolClient,
  person: string | null,
  id: string | null = null,
) {
  const { rows } = await c.query(
    `SELECT i.id,i.title,i.why,i.made,extract(epoch from i.made_at)*1000 AS "madeAt",i.source,
    jsonb_build_object('personId',a.id,'name',a.name) AS "personA",jsonb_build_object('personId',b.id,'name',b.name) AS "personB"
    FROM app.presence_atlas_intros i JOIN app.presence_people a ON a.tenant_id=i.tenant_id AND a.id=i.person_a
    JOIN app.presence_people b ON b.tenant_id=i.tenant_id AND b.id=i.person_b
    WHERE i.tenant_id=$1 AND ($2::uuid IS NULL OR $2 IN (i.person_a,i.person_b))
    AND ($3::uuid IS NULL OR i.id=$3) ORDER BY i.updated_at DESC,i.id LIMIT 500`,
    [tenantId, person, id],
  );
  return rows.map((row) => ({
    ...row,
    madeAt: row.madeAt === null ? null : Number(row.madeAt),
  }));
}
export function registerAtlasRoutes(app: FastifyInstance, db: pg.Pool) {
  const route = (
    method: "GET" | "PUT" | "POST" | "DELETE" | "PATCH",
    url: string,
    run: (
      ctx: AdminContext,
      req: FastifyRequest,
      reply: FastifyReply,
    ) => Promise<unknown>,
    bodyLimit?: number,
  ) =>
    app.route({
      method,
      url: crmBase + "/atlas" + url,
      bodyLimit,
      handler: async (req, reply) => {
        try {
          const result = await adminContext(db, req, (ctx) =>
            run(ctx, req, reply),
          );
          return result === undefined ? reply.code(204).send() : result;
        } catch (error) {
          if (error instanceof AtlasImportError) denied(400);
          throw error;
        }
      },
    });
  route("GET", "/agenda", async ({ c }) => {
    const today = (
      await c.query(
        "SELECT (now() AT TIME ZONE 'America/Sao_Paulo')::date::text AS date",
      )
    ).rows[0].date as string;
    const { rows } = await c.query<{
      personId: string;
      name: string;
      kind: string;
      active: boolean;
      status: string;
      metDate: string | null;
      scheduledAt: string | null;
      inside: boolean;
    }>(
      `
      SELECT p.id AS "personId",p.name,p.kind,p.active,coalesce(r.status,'not-contacted') AS status,r.met_date::text AS "metDate",
        to_char(r.scheduled_at,'YYYY-MM-DD"T"HH24:MI') AS "scheduledAt",coalesce(p.active AND e.type='in',false) AS inside
      FROM app.presence_people p LEFT JOIN app.presence_atlas_relationships r ON r.tenant_id=p.tenant_id AND r.person_id=p.id
      LEFT JOIN LATERAL (SELECT type FROM app.presence_events WHERE tenant_id=p.tenant_id AND person_id=p.id
        AND area='front-door' AND type IN ('in','out') ORDER BY at DESC,seq DESC LIMIT 1) e ON true
      WHERE p.tenant_id=$1 AND ((p.kind='member' AND p.active) OR r.id IS NOT NULL) ORDER BY p.name,p.id`,
      [tenantId],
    );
    const scheduled = rows
      .filter((p) => p.status === "scheduled")
      .sort((a, b) =>
        (a.scheduledAt ?? "9999").localeCompare(b.scheduledAt ?? "9999"),
      );
    const met = rows.filter(
      (p) => p.status === "met" || p.status === "follow-up",
    );
    const followUps = rows.filter((p) => p.status === "follow-up");
    const notContacted = rows.filter(
      (p) => p.kind === "member" && p.active && p.status === "not-contacted",
    );
    return {
      today,
      counts: {
        members: rows.filter((p) => p.kind === "member" && p.active).length,
        met: met.length,
        scheduled: scheduled.length,
        followUp: followUps.length,
        notContacted: notContacted.length,
      },
      scheduledToday: scheduled.filter((p) => p.scheduledAt?.startsWith(today)),
      upcoming: scheduled.filter(
        (p) => !p.scheduledAt || p.scheduledAt.slice(0, 10) > today,
      ),
      overdue: scheduled.filter(
        (p) => p.scheduledAt && p.scheduledAt.slice(0, 10) < today,
      ),
      metToday: met.filter((p) => p.metDate === today),
      followUps,
      notContacted,
      atHouse: notContacted.filter((p) => p.inside),
    };
  });
  route("GET", "/people/:id", async ({ c }, req) => {
    const { id } = idParam.parse(req.params);
    const person = found(
      (
        await c.query(
          'SELECT id AS "personId",name,kind,company,active FROM app.presence_people WHERE tenant_id=$1 AND id=$2',
          [tenantId, id],
        )
      ).rows[0],
    );
    return {
      person,
      relationship: view(
        (
          await c.query(
            `SELECT ${relationship} FROM app.presence_atlas_relationships WHERE tenant_id=$1 AND person_id=$2`,
            [tenantId, id],
          )
        ).rows[0],
      ),
      intros: await intros(c, id),
    };
  });
  route(
    "PUT",
    "/people/:id",
    async (ctx, req) => {
      const { id } = idParam.parse(req.params);
      const input = z
        .object({
          status: z.enum(ATLAS_STATUSES),
          metDate: text(20).nullish(),
          scheduledAt: text(20).nullish(),
          notes: text(20000),
          discovery: text(20000),
          answers: z.array(text(5000)).max(6),
          nps: z.number().int().min(0).max(10).nullish(),
          nextSteps: text(20000),
          expectedUpdatedAt: z
            .number()
            .int()
            .nonnegative()
            .nullable()
            .optional(),
        })
        .strict()
        .parse(req.body);
      await personLock(ctx, id);
      if (input.expectedUpdatedAt !== undefined) {
        const current = view(
          (
            await ctx.c.query(
              `SELECT ${relationship} FROM app.presence_atlas_relationships WHERE tenant_id=$1 AND person_id=$2`,
              [tenantId, id],
            )
          ).rows[0],
        );
        if (current.updatedAt !== input.expectedUpdatedAt) denied(409);
      }
      const result = await save(ctx, id, {
        ...input,
        metDate: atlasDay(input.metDate, "metDate"),
        scheduledAt: atlasMeeting(input.scheduledAt, "scheduledAt"),
        answers: atlasAnswers(input.answers, "answers"),
        nps: input.nps ?? undefined,
      });
      await audit(
        ctx,
        "relationship_update",
        { person: id },
        Object.keys(input).filter((k) => k !== "expectedUpdatedAt"),
      );
      return { relationship: result };
    },
    128 * 1024,
  );
  route("GET", "/feedback", async ({ c }) => {
    const { rows } = await c.query<{
      personId: string;
      name: string;
      answers: string[];
      nps: number | null;
    }>(
      `SELECT r.person_id AS "personId",p.name,r.answers,r.nps
      FROM app.presence_atlas_relationships r JOIN app.presence_people p ON p.tenant_id=r.tenant_id AND p.id=r.person_id
      WHERE r.tenant_id=$1 ORDER BY p.name,p.id`,
      [tenantId],
    );
    const responses = rows
      .filter((r) => r.nps !== null || r.answers.some(Boolean))
      .map(({ nps, ...r }) => ({
        ...r,
        score: atlasScore({ ...r, nps: nps ?? undefined }) ?? null,
      }));
    const scores = responses.flatMap((r) =>
      r.score === null ? [] : [r.score],
    );
    const promoters = scores.filter((n) => n >= 9).length,
      detractors = scores.filter((n) => n <= 6).length;
    return {
      responses,
      summary: {
        responses: responses.length,
        scores: scores.length,
        average: scores.length
          ? scores.reduce((a, b) => a + b, 0) / scores.length
          : null,
        nps: scores.length
          ? Math.round(((promoters - detractors) * 100) / scores.length)
          : null,
        promoters,
        detractors,
        passives: scores.length - promoters - detractors,
        distribution: Array.from(
          { length: 11 },
          (_, n) => scores.filter((score) => score === n).length,
        ),
      },
    };
  });
  route("GET", "/intros", async ({ c }) => ({ intros: await intros(c, null) }));
  route("POST", "/intros", async (ctx, req) => {
    const { personA, personB, title, why } = z
      .object({
        personA: z.uuid(),
        personB: z.uuid(),
        title: required(500),
        why: text(500).default(""),
      })
      .strict()
      .parse(req.body);
    if (personA === personB) denied(400);
    const people = await ctx.c.query(
      "SELECT 1 FROM app.presence_people WHERE tenant_id=$1 AND id=ANY($2::uuid[])",
      [tenantId, [personA, personB]],
    );
    if (people.rowCount !== 2) denied(404);
    const id = randomUUID();
    const result = await ctx.c.query(
      `INSERT INTO app.presence_atlas_intros(id,tenant_id,person_a,person_b,title,why,made,source,created_by,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,false,'admin',$7,now(),now()) ON CONFLICT DO NOTHING`,
      [id, tenantId, personA, personB, title, why, ctx.member],
    );
    if (!result.rowCount) denied(409);
    await audit(ctx, "intro_create", { intro: id });
    return { intro: (await intros(ctx.c, null, id))[0] };
  });
  route("PATCH", "/intros/:id", async (ctx, req) => {
    const { id } = idParam.parse(req.params);
    const { made } = z.object({ made: z.boolean() }).strict().parse(req.body);
    found(
      (
        await ctx.c.query(
          `UPDATE app.presence_atlas_intros SET made=$3,made_at=CASE WHEN $3 THEN coalesce(made_at,now()) ELSE NULL END,
      updated_at=now() WHERE tenant_id=$1 AND id=$2 RETURNING id`,
          [tenantId, id, made],
        )
      ).rows[0],
    );
    await audit(ctx, "intro_update", { intro: id }, ["made"]);
    return { intro: (await intros(ctx.c, null, id))[0] };
  });
  route("DELETE", "/intros/:id", async (ctx, req) => {
    const { id } = idParam.parse(req.params);
    found(
      (
        await ctx.c.query(
          "DELETE FROM app.presence_atlas_intros WHERE tenant_id=$1 AND id=$2 RETURNING id",
          [tenantId, id],
        )
      ).rows[0],
    );
    await audit(ctx, "intro_delete", { intro: id });
  });
  route("GET", "/imports", async ({ c }) => ({
    imports: (
      await c.query(
        `SELECT ${batch} FROM app.presence_atlas_imports WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT 100`,
        [tenantId],
      )
    ).rows,
  }));
  route(
    "POST",
    "/imports",
    async (ctx, req) => {
      const { fileName, payload } = z
        .object({
          fileName: required(200),
          payload: z
            .string()
            .min(1)
            .max(1024 * 1024),
        })
        .strict()
        .parse(req.body);
      const parsed = parseAtlasExport(payload);
      const id = randomUUID();
      await ctx.c.query(
        `INSERT INTO app.presence_atlas_imports(id,tenant_id,file_name,exported_at,status,rows,intros,created_by,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,now(),now())`,
        [
          id,
          tenantId,
          fileName,
          parsed.exportedAt ?? null,
          parsed.rows.length ? "open" : "closed",
          parsed.rows.length,
          parsed.intros.length,
          ctx.member,
        ],
      );
      await ctx.c.query(
        `INSERT INTO app.presence_atlas_import_rows(id,tenant_id,import_id,atlas_id,name_hint,intro_only,state,record)
      SELECT row.id,$1,$2,row."atlasId",row."nameHint",row."introOnly",'pending',row.record
      FROM jsonb_to_recordset($3) AS row(id uuid,"atlasId" text,"nameHint" text,"introOnly" boolean,record jsonb)`,
        [
          tenantId,
          id,
          JSON.stringify(
            parsed.rows.map((row) => ({ ...row, id: randomUUID() })),
          ),
        ],
      );
      await ctx.c.query(
        `INSERT INTO app.presence_atlas_import_intros(id,tenant_id,import_id,atlas_a,atlas_b,applied)
      SELECT row.id,$1,$2,row."atlasA",row."atlasB",false FROM jsonb_to_recordset($3) AS row(id uuid,"atlasA" text,"atlasB" text)`,
        [
          tenantId,
          id,
          JSON.stringify(
            parsed.intros.map((row) => ({ ...row, id: randomUUID() })),
          ),
        ],
      );
      await audit(ctx, "import_stage", { batch: id });
      return {
        importId: id,
        rows: parsed.rows.length,
        intros: parsed.intros.length,
      };
    },
    2 * 1024 * 1024,
  );
  route("GET", "/imports/:id", async ({ c }, req) => {
    const { id } = idParam.parse(req.params);
    const header = found(
      (
        await c.query(
          `SELECT ${batch} FROM app.presence_atlas_imports WHERE tenant_id=$1 AND id=$2`,
          [tenantId, id],
        )
      ).rows[0],
    );
    const { rows } = await c.query(
      `SELECT r.id AS "rowId",r.atlas_id AS "atlasId",r.name_hint AS "nameHint",coalesce(r.intro_only,false) AS "introOnly",
      r.state,r.record,p.id AS person_id,p.name FROM app.presence_atlas_import_rows r LEFT JOIN app.presence_people p
      ON p.tenant_id=r.tenant_id AND p.id=r.person_id WHERE r.tenant_id=$1 AND r.import_id=$2 ORDER BY r.atlas_id`,
      [tenantId, id],
    );
    return {
      ...header,
      rows: rows.map(({ record, person_id, name, ...row }) => ({
        ...row,
        person: person_id ? { personId: person_id, name } : null,
        summary: {
          status: record.status,
          metDate: record.metDate ?? null,
          scheduledAt: record.scheduledAt ?? null,
          hasNotes: Boolean(record.notes || record.discovery),
          answers: record.answers.filter(Boolean).length,
          nps: record.nps ?? null,
          checks: Object.keys(record.checks ?? {}).length,
        },
      })),
    };
  });
  for (const action of ["match", "skip"] as const)
    route("POST", "/import-rows/:id/" + action, async (ctx, req, reply) => {
      const { id } = idParam.parse(req.params);
      const { import_id } = found(
        (
          await ctx.c.query(
            "SELECT import_id FROM app.presence_atlas_import_rows WHERE tenant_id=$1 AND id=$2",
            [tenantId, id],
          )
        ).rows[0],
      );
      await ctx.c.query(
        "SELECT id FROM app.presence_atlas_imports WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
        [tenantId, import_id],
      );
      const row = found(
        (
          await ctx.c.query(
            "SELECT * FROM app.presence_atlas_import_rows WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
            [tenantId, id],
          )
        ).rows[0],
      );
      if (row.state !== "pending") {
        reply.code(409);
        return { state: "resolved", error: "Esse registro já foi revisado." };
      }
      let personId: string | null = null;
      if (action === "match") {
        const input = z
          .object({ personId: z.uuid(), overwrite: z.boolean() })
          .strict()
          .parse(req.body);
        personId = input.personId;
        await personLock(ctx, personId);
        const claimed = await ctx.c.query(
          "SELECT id FROM app.presence_atlas_import_rows WHERE tenant_id=$1 AND import_id=$2 AND person_id=$3",
          [tenantId, import_id, personId],
        );
        if (claimed.rowCount) {
          reply.code(409);
          return {
            state: "duplicate",
            error: "Essa pessoa já foi usada nesta importação.",
          };
        }
        if (!row.intro_only) {
          const existing = await ctx.c.query(
            `SELECT ${relationship} FROM app.presence_atlas_relationships WHERE tenant_id=$1 AND person_id=$2`,
            [tenantId, personId],
          );
          if (existing.rows[0] && !input.overwrite) {
            reply.code(409);
            return {
              state: "conflict",
              existing: view(existing.rows[0]),
              error:
                "Essa pessoa já tem dados no Atlas; confirme para substituir.",
            };
          }
          await save(ctx, personId, {
            ...row.record,
            nextSteps: existing.rows[0]?.nextSteps ?? "",
            atlasId: row.atlas_id,
          });
        }
      }
      const state = action === "match" ? "applied" : "skipped";
      await ctx.c.query(
        "UPDATE app.presence_atlas_import_rows SET state=$3,person_id=$4,resolved_by=$5,resolved_at=now() WHERE tenant_id=$1 AND id=$2",
        [tenantId, id, state, personId, ctx.member],
      );
      let applied = 0;
      if (personId) {
        const pairs = await ctx.c.query(
          `SELECT i.id,a.person_id AS a,b.person_id AS b FROM app.presence_atlas_import_intros i
        JOIN app.presence_atlas_import_rows a ON a.tenant_id=i.tenant_id AND a.import_id=i.import_id AND a.atlas_id=i.atlas_a
        JOIN app.presence_atlas_import_rows b ON b.tenant_id=i.tenant_id AND b.import_id=i.import_id AND b.atlas_id=i.atlas_b
        WHERE i.tenant_id=$1 AND i.import_id=$2 AND NOT i.applied AND a.state='applied' AND b.state='applied'
        AND $3 IN (a.person_id,b.person_id)`,
          [tenantId, import_id, personId],
        );
        for (const pair of pairs.rows) {
          await ctx.c.query(
            `INSERT INTO app.presence_atlas_intros(id,tenant_id,person_a,person_b,title,why,made,made_at,source,created_by,created_at,updated_at)
          VALUES($1,$2,$3,$4,'','',true,now(),'atlas_import',$5,now(),now())
          ON CONFLICT (tenant_id,least(person_a,person_b),greatest(person_a,person_b)) DO UPDATE
          SET made=true,made_at=coalesce(presence_atlas_intros.made_at,now()),updated_at=now()`,
            [randomUUID(), tenantId, pair.a, pair.b, ctx.member],
          );
          await ctx.c.query(
            "UPDATE app.presence_atlas_import_intros SET applied=true WHERE tenant_id=$1 AND id=$2",
            [tenantId, pair.id],
          );
          applied++;
        }
      }
      await ctx.c.query(
        `UPDATE app.presence_atlas_imports SET updated_at=now(),status=CASE WHEN EXISTS(
      SELECT 1 FROM app.presence_atlas_import_rows WHERE tenant_id=$1 AND import_id=$2 AND state='pending') THEN 'open' ELSE 'closed' END
      WHERE tenant_id=$1 AND id=$2`,
        [tenantId, import_id],
      );
      await audit(ctx, action === "match" ? "import_match" : "import_skip", {
        person: personId ?? undefined,
        batch: import_id,
        atlasId: row.atlas_id,
      });
      return { state, ...(action === "match" ? { intros: applied } : {}) };
    });
}
