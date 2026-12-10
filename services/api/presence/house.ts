import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { bearer } from "../../../packages/auth/index.ts";
import { presenceObjects } from "./objects.ts";
import {
  hasBearer,
  header,
  rawBodies,
  samePresenceOrigin,
} from "./protocol.ts";
import { statsAccumulator } from "./stats.ts";
import {
  addEvent,
  frontDoor,
  lastMovement,
  nameKey,
  normalizePhone,
  personByFace,
  personByRef,
  presenceContext,
  presenceTenant,
  publicId,
  type Person,
  type PresenceEvent,
} from "./store.ts";
import { resolveBound, spAddDays, spDay } from "./time.ts";

const kinds = ["member", "staff", "guest", "unknown"];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const photoLimit = 300 * 1024;
const jsonLimit = 450 * 1024;
const photoPath = "/api/people/:id/photo";
const invalidPhoto = "Foto inválida ou muito grande.";
const missing = "Pessoa não encontrada.";
const deniedWords = [
  "denied",
  "deny",
  "negado",
  "fail",
  "failed",
  "reject",
  "rejected",
  "blocked",
];
const grantedWords = [
  "granted",
  "grant",
  "ok",
  "success",
  "allowed",
  "liberado",
  "permitido",
];

class HouseError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
function invalid(message: string): never {
  throw new HouseError(400, message);
}
function conflict(message: string): never {
  throw new HouseError(409, message);
}
function notFound(): never {
  throw new HouseError(404, missing);
}

function text(value: unknown, max = 120) {
  return typeof value === "string"
    ? value.trim().slice(0, max)
    : typeof value === "number"
      ? String(value)
      : "";
}
function cleanArea(value: unknown, fallback = frontDoor) {
  if (value === undefined || value === null || value === "") return fallback;
  const area = typeof value === "string" && value.trim().toLowerCase();
  return area && /^[a-z0-9][a-z0-9_.-]{0,39}$/.test(area) ? area : null;
}
function photoUrl(base: string, person: Person) {
  return person.photo_version === null
    ? person.photo_url
    : `${base}/api/people/${encodeURIComponent(publicId(person))}/photo?v=${person.photo_version}`;
}
function summary(person: Person) {
  return {
    id: publicId(person),
    name: person.name,
    facial_id: person.facial_id,
    kind: person.kind,
  };
}
function member(
  base: string,
  person: Person,
  at: Date | null,
  inside: boolean,
) {
  const photo = photoUrl(base, person);
  return {
    ...summary(person),
    email: person.email,
    nome: person.name,
    foto: photo,
    id_facial: person.facial_id,
    tipo: person.kind,
    telefone: person.phone,
    ativo: person.active,
    notas: person.notes,
    empresa: person.company,
    nome_completo: person.full_name,
    dentro: inside,
    ultimo_evento_em: at,
    criado_em: person.created_at,
    atualizado_em: person.updated_at,
    photo_url: photo,
    phone: person.phone,
    active: person.active,
    notes: person.notes,
    company: person.company,
    full_name: person.full_name,
    inside,
    last_event_at: at,
    created_at: person.created_at,
    updated_at: person.updated_at,
  };
}
function responseEvent(event: PresenceEvent, person: Person) {
  return {
    id: Number(event.seq),
    external_id: event.external_id,
    person_id: publicId(person),
    person: person.name,
    facial_id: person.facial_id,
    person_kind: person.kind,
    area: event.area,
    type: event.type,
    direction: event.direction,
    device: event.device,
    at: event.at,
    source: event.source,
  };
}
function numberParam(
  value: string | null,
  fallback: number,
  low: number,
  high: number,
) {
  const number = parseInt(value ?? "", 10);
  return Number.isFinite(number)
    ? Math.min(high, Math.max(low, number))
    : fallback;
}
function bound(value: string, end: boolean, name: string) {
  return resolveBound(value, end) ?? invalid(`invalid ${name}`);
}
function direction(value: string) {
  if (["in", "entry", "enter", "entrada", "entrou"].includes(value))
    return "in";
  if (["out", "exit", "leave", "saida", "saída", "saiu"].includes(value))
    return "out";
}
function body(req: FastifyRequest, message: string): Record<string, unknown> {
  try {
    if (Buffer.isBuffer(req.body)) {
      const parsed: unknown = JSON.parse(req.body.toString("utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
        return parsed as Record<string, unknown>;
    }
  } catch {}
  return invalid(message);
}

async function byName(c: pg.PoolClient, name: string) {
  return (
    await c.query<Person>(
      "SELECT * FROM app.presence_people WHERE tenant_id=$1 AND name_key=$2 ORDER BY created_at,id LIMIT 1",
      [presenceTenant, nameKey(name)],
    )
  ).rows[0];
}
async function eventWithExternal(c: pg.PoolClient, key: string) {
  if (!key) return;
  return (
    await c.query<PresenceEvent>(
      "SELECT * FROM app.presence_events WHERE tenant_id=$1 AND external_id=$2 ORDER BY seq LIMIT 1",
      [presenceTenant, key],
    )
  ).rows[0];
}
async function writeEvent(c: pg.PoolClient, b: Record<string, unknown>) {
  const source = text(b.source, 60);
  const face = text(b.facial_id ?? b.id_facial, 60);
  const type = text(b.type, 20).toLowerCase();
  const result = text(b.result ?? b.resultado, 20).toLowerCase();
  const denied = deniedWords.includes(type) || deniedWords.includes(result);
  const externalId = text(b.external_id ?? b.event_id, 200);
  if (source.toLowerCase() === "face") {
    if (!face) return invalid("`facial_id` is required");
    const person = !denied ? await personByFace(c, face) : undefined;
    if (!person?.active || !["member", "staff"].includes(person.kind))
      return { ok: true, matched: false };
    const inside = (await lastMovement(c, person.id, frontDoor))?.type === "in";
    const duplicate = inside || Boolean(await eventWithExternal(c, externalId));
    if (!duplicate)
      await addEvent(c, {
        person: person.id,
        area: frontDoor,
        type: "in",
        at: new Date(),
        source: "face",
        device: "face-reader",
        externalId: externalId || undefined,
      });
    return {
      ok: true,
      matched: true,
      duplicate,
      inside: duplicate ? inside : true,
    };
  }
  const ref = text(b.person ?? b.nome ?? b.name);
  if (!face && !ref)
    return invalid(
      "`facial_id` (número do usuário da porta) or `person` (name) is required",
    );
  if (result && !deniedWords.includes(result) && !grantedWords.includes(result))
    return invalid('`result` must be "granted" or "denied"');
  const dir =
    direction(type) ??
    direction(text(b.direction ?? b.direcao, 20).toLowerCase());
  if (!denied && !dir)
    return invalid(
      '`type` (or `direction`) must be "in"/"out" (aliases: entry, exit)',
    );
  const area =
    cleanArea(b.area ?? b.door) ??
    invalid("invalid `area`/`door` (a-z, 0-9, - _ .; max 40)");
  const at = b.at == null || b.at === "" ? new Date() : new Date(String(b.at));
  if (!Number.isFinite(at.getTime()))
    return invalid("`at` must be an ISO 8601 time");
  const previous = await eventWithExternal(c, externalId);
  let person = previous && (await personByRef(c, previous.person_id));
  if (!previous) {
    const proposed = text(b.person_name);
    const external = text(b.person_external_id);
    if (face) {
      person = await personByFace(c, face);
      if (!person) {
        const named = proposed ? await byName(c, proposed) : undefined;
        if (named && !named.facial_id)
          person = (
            await c.query<Person>(
              "UPDATE app.presence_people SET facial_id=$3,door_revision=door_revision+1,updated_at=now() WHERE tenant_id=$1 AND id=$2 RETURNING *",
              [presenceTenant, named.id, face],
            )
          ).rows[0];
        else
          person = await newPerson(
            c,
            proposed && !named ? proposed : `ID ${face} (sem cadastro)`,
            proposed && !named ? "member" : "unknown",
            face,
          );
      }
    } else {
      person =
        (await personByRef(c, external || ref)) ??
        (await personByRef(c, ref)) ??
        (await byName(c, proposed || ref));
      if (!person)
        person = await newPerson(
          c,
          proposed || ref,
          "member",
          undefined,
          external || (proposed ? ref : undefined),
        );
    }
  }
  if (!person) return notFound();
  const entry = previous
    ? null
    : responseEvent(
        await addEvent(c, {
          person: person.id,
          area,
          type: denied ? "denied" : dir!,
          at,
          source: source || undefined,
          direction: denied ? dir : undefined,
          device: text(b.device ?? b.device_id, 80) || undefined,
          externalId: externalId || undefined,
          meta: JSON.stringify(b).length <= 4000 ? b : undefined,
        }),
        person,
      );
  const inside =
    (await lastMovement(c, person.id, previous?.area ?? area))?.type === "in";
  const event =
    entry &&
    (({ external_id: _external, person_kind: _kind, ...rest }) => rest)(entry);
  return {
    ok: true,
    duplicate: Boolean(previous),
    event,
    person: summary(person),
    unknown_person: person.kind === "unknown",
    inside,
  };
}

async function newPerson(
  c: pg.PoolClient,
  name: string,
  kind: string,
  face?: string,
  external?: string,
) {
  const row = (
    await c.query<Person>(
      `INSERT INTO app.presence_people (id,tenant_id,source_uuid,name,name_key,kind,facial_id,external_id,active)
     VALUES ($1,$2,$1::uuid::text,$3,$4,$5,$6,$7,true) RETURNING *`,
      [randomUUID(), presenceTenant, name, nameKey(name), kind, face, external],
    )
  ).rows[0];
  if (!row) throw new Error("Presence person insert returned no row");
  return row;
}

async function retainAlias(c: pg.PoolClient, person: Person, face: string) {
  const owner = await personByFace(c, face);
  if (owner && owner.id !== person.id)
    return conflict("Esse ID facial já pertence a outra pessoa.");
  await c.query(
    `INSERT INTO app.presence_person_facial_ids (id,tenant_id,person_id,facial_id)
     SELECT $1,$2,$3,$4 WHERE NOT EXISTS (
       SELECT 1 FROM app.presence_person_facial_ids WHERE tenant_id=$2 AND person_id=$3 AND facial_id=$4
     )`,
    [randomUUID(), presenceTenant, person.id, face],
  );
}

async function saveMember(
  c: pg.PoolClient,
  base: string,
  b: Record<string, unknown>,
  ref?: string,
  photo?: Photo,
) {
  const pick = (...keys: string[]) =>
    b[keys.find((key) => Object.hasOwn(b, key)) ?? ""];
  const name = text(pick("nome", "name"));
  const byRefFace = ref ? await personByFace(c, ref) : undefined;
  const byRefId = ref && !byRefFace ? await personByRef(c, ref) : undefined;
  if (ref && !byRefFace && !byRefId && uuid.test(ref)) return notFound();
  const inputId = typeof b.id === "string" && b.id ? b.id : undefined;
  let person = byRefId ?? (inputId ? await personByRef(c, inputId) : undefined);
  if (inputId && !person) return notFound();
  const rawFace = byRefFace
    ? undefined
    : ref && !byRefId
      ? ref
      : pick("id_facial", "facial_id");
  const face = text(rawFace, 60);
  const owner = byRefFace ?? (face ? await personByFace(c, face) : undefined);
  const kind = text(pick("tipo", "kind"), 20);
  person ??= owner;
  const named =
    name && (kind || person?.kind) !== "guest"
      ? await byName(c, name)
      : undefined;
  person ??= named;
  if (person && owner && person.id !== owner.id)
    return conflict("Esse ID facial já pertence a outra pessoa.");
  if (person && named && person.id !== named.id)
    return conflict("Já existe uma pessoa com esse nome.");
  if (
    person?.facial_id &&
    (rawFace === null || (typeof rawFace === "string" && !face))
  )
    return conflict("Não é possível remover um ID facial por aqui.");
  if (
    person?.facial_id &&
    face &&
    face !== person.facial_id &&
    (
      await c.query(
        "SELECT 1 FROM app.presence_people WHERE tenant_id=$1 AND id=$2 AND door_confirmed_at IS NOT NULL",
        [presenceTenant, person.id],
      )
    ).rowCount
  )
    return conflict("O ID facial confirmado não pode ser alterado.");
  if (kind && !kinds.includes(kind))
    return invalid(`tipo deve ser: ${kinds.join(", ")}`);
  const active = pick("ativo", "active");
  if (active !== undefined && typeof active !== "boolean")
    return invalid("ativo deve ser true/false");
  const original = person;
  if (!person) {
    if (!name)
      return invalid("nome é obrigatório para cadastrar uma pessoa nova");
    person = await newPerson(c, name, kind || "member", face || undefined);
  }
  const values: Record<string, unknown> = {};
  if (name) {
    values.name = name;
    values.name_key = nameKey(name);
  }
  if (face) values.facial_id = face;
  if (active !== undefined) values.active = active;
  if (kind) values.kind = kind;
  else if (person.kind === "unknown" && name && name !== person.name)
    values.kind = "member";
  for (const [field, max, ...keys] of [
    ["photo_url", 500, "foto", "photo_url", "foto_url"],
    ["phone", 60, "telefone", "phone"],
    ["notes", 1000, "notas", "notes"],
    ["company", 120, "empresa", "company"],
    ["full_name", 120, "nome_completo", "full_name"],
    ["email", 120, "email"],
  ] as const) {
    const raw = pick(...keys);
    if (raw === null || typeof raw === "string" || typeof raw === "number")
      values[field] = text(raw, max) || null;
  }
  if (
    typeof values.photo_url === "string" &&
    !/^https?:\/\//i.test(values.photo_url)
  )
    return invalid("foto deve ser uma URL http(s) (ou use foto_base64)");
  if ("phone" in values) values.phone_e164 = normalizePhone(values.phone);
  if (typeof values.email === "string")
    values.email = values.email.toLowerCase();
  const entries = Object.entries(values);
  if (entries.length) {
    const current = person;
    const updated = (
      await c.query<Person>(
        `UPDATE app.presence_people SET ${entries.map(([column], i) => `${column}=$${i + 3}`).join(",")},
      updated_at=now(), door_revision=door_revision+CASE WHEN $${entries.length + 3} THEN 1 ELSE 0 END
     WHERE tenant_id=$1 AND id=$2 RETURNING *`,
        [
          presenceTenant,
          person.id,
          ...entries.map(([, value]) => value),
          entries.some(
            ([field, value]) =>
              ["name", "kind", "email", "facial_id", "active"].includes(
                field,
              ) && value !== current[field as keyof Person],
          ),
        ],
      )
    ).rows[0];
    if (!updated) return notFound();
    person = updated;
  }
  if (values.email)
    for (const email of new Set([
      original?.email?.toLowerCase(),
      person.email,
    ])) {
      if (!email) continue;
      await c.query(
        `INSERT INTO app.presence_person_emails (id,tenant_id,person_id,email,source)
       SELECT $1,$2,$3,$4,'admin' WHERE NOT EXISTS (
         SELECT 1 FROM app.presence_person_emails WHERE tenant_id=$2 AND person_id=$3 AND lower(email)=$4
       )`,
        [randomUUID(), presenceTenant, person.id, email],
      );
    }
  if (original?.facial_id && original.facial_id !== person.facial_id)
    await retainAlias(c, person, original.facial_id);
  if ("extra_facial_ids" in b || "facial_ids" in b) {
    const raw = b.extra_facial_ids ?? b.facial_ids;
    const parts: unknown = typeof raw === "string" ? raw.split(",") : raw;
    if (!Array.isArray(parts))
      return invalid("Outros IDs faciais devem ser uma lista.");
    const wanted = new Set<string>();
    for (const part of parts) {
      if (typeof part !== "string")
        return invalid("Outros IDs faciais devem ser texto.");
      const id = part.trim();
      if (id.length > 60) return invalid("ID facial longo demais.");
      if (id) wanted.add(id);
    }
    const existing = (
      await c.query<{ facial_id: string }>(
        "SELECT facial_id FROM app.presence_person_facial_ids WHERE tenant_id=$1 AND person_id=$2",
        [presenceTenant, person.id],
      )
    ).rows;
    const primaryFace = person.facial_id;
    if (
      existing.some(
        ({ facial_id }) =>
          facial_id !== original?.facial_id &&
          facial_id !== primaryFace &&
          !wanted.has(facial_id),
      )
    )
      return conflict("Não é possível remover um ID facial por aqui.");
    for (const alias of wanted) await retainAlias(c, person, alias);
  }
  if (photo) person = await savePhoto(c, person, photo);
  const last = await lastMovement(c, person.id, frontDoor);
  return {
    ok: true,
    created: !original,
    member: member(base, person, last?.at ?? null, last?.type === "in"),
  };
}

type Photo = { key: string; mime: string };
function photoMime(bytes: Buffer) {
  if (
    bytes.length > 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  )
    return "image/jpeg";
  if (
    bytes.length > 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return "image/png";
  if (
    bytes.length > 12 &&
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP"
  )
    return "image/webp";
  return null;
}
async function upload<T>(bytes: Buffer, fn: (photo: Photo) => Promise<T>) {
  if (!bytes.length || bytes.length > photoLimit) return invalid(invalidPhoto);
  const mime =
    photoMime(bytes) ?? conflict("A foto precisa ser JPEG, PNG ou WebP.");
  const objects = presenceObjects();
  const key = `presence-house/${randomUUID()}`;
  await objects.put(key, bytes, mime);
  try {
    return await fn({ key, mime });
  } catch (error) {
    if (error instanceof HouseError) await objects.remove(key).catch(() => {});
    throw error;
  }
}
async function savePhoto(c: pg.PoolClient, person: Person, photo?: Photo) {
  await c.query(
    "DELETE FROM app.presence_person_photos WHERE tenant_id=$1 AND person_id=$2",
    [presenceTenant, person.id],
  );
  if (photo)
    await c.query(
      "INSERT INTO app.presence_person_photos (id,tenant_id,person_id,object_key,mime) VALUES ($1,$2,$3,$4,$5)",
      [randomUUID(), presenceTenant, person.id, photo.key, photo.mime],
    );
  const updated = (
    await c.query<Person>(
      `UPDATE app.presence_people SET photo_url=NULL,photo_version=CASE WHEN $3 THEN coalesce(photo_version,0)+1 ELSE NULL END,
      updated_at=now() WHERE tenant_id=$1 AND id=$2 RETURNING *`,
      [presenceTenant, person.id, Boolean(photo)],
    )
  ).rows[0];
  if (!updated) return notFound();
  return updated;
}

export function registerHouse(
  app: FastifyInstance,
  db: pg.Pool,
  options: { key: string; origin: string },
) {
  app.register(async (routes) => {
    rawBodies(routes);
    const base = options.origin;
    const actors = new WeakMap<FastifyRequest, string>();
    const protect =
      (keyOnly = false) =>
      async (req: FastifyRequest, reply: FastifyReply) => {
        reply.header("cache-control", "private, no-store");
        if (hasBearer(req, options.key)) return;
        if (!keyOnly)
          try {
            const identity = await bearer(req);
            const allowed = await presenceContext(
              db,
              "house",
              false,
              async (c) =>
                (
                  await c.query<{ allowed: boolean }>(
                    "SELECT app.is_member_platform_admin($1) AS allowed",
                    [presenceTenant],
                  )
                ).rows[0]?.allowed,
              identity.actor,
            );
            if (allowed) {
              if (
                !["GET", "HEAD"].includes(req.method) &&
                !samePresenceOrigin(req, base)
              )
                return reply.code(403).send({ error: "forbidden" });
              actors.set(req, identity.actor);
              return;
            }
          } catch {}
        return reply
          .header("www-authenticate", "Bearer")
          .code(401)
          .send({ error: "unauthorized" });
      };
    const run = <T>(
      req: FastifyRequest,
      write: boolean,
      fn: (c: pg.PoolClient) => Promise<T>,
    ) => presenceContext(db, "house", write, fn, actors.get(req));
    const route = {
      config: { presenceSameOrigin: true },
      onRequest: protect(),
    };
    routes.setErrorHandler(
      (error: { code?: string; message?: string }, req, reply) => {
        if (error instanceof HouseError)
          return reply.code(error.status).send({ error: error.message });
        if (error.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
          const path = req.routeOptions.url;
          return reply.code(400).send({
            error:
              path === photoPath
                ? invalidPhoto
                : path === "/api/events"
                  ? "invalid JSON body"
                  : "JSON inválido",
          });
        }
        return reply.code(500).send({ error: "erro interno" });
      },
    );
    for (const path of ["/api/health", "/api/presence/health"])
      routes.get(path, async () => ({
        ok: true,
        service: "haus-presence-api",
        time: new Date().toISOString(),
      }));
    routes.get("/api/presence", route, async (req) =>
      run(req, false, async (c) => {
        const area =
          cleanArea(query(req).get("area")) ?? invalid("invalid area");
        const rows = (
          await c.query<
            Person & { last_at: Date; last_type: string; since: Date }
          >(
            `SELECT p.*,last.at AS last_at,last.type AS last_type,visit.since
         FROM app.presence_people p
         JOIN LATERAL (SELECT at,seq,type FROM app.presence_events WHERE tenant_id=p.tenant_id AND person_id=p.id
           AND area=$2 AND type IN ('in','out') ORDER BY at DESC,seq DESC LIMIT 1) last ON true
         LEFT JOIN LATERAL (SELECT at,seq FROM app.presence_events WHERE tenant_id=p.tenant_id AND person_id=p.id
           AND area=$2 AND type='out' ORDER BY at DESC,seq DESC LIMIT 1) exit ON last.type='in'
         LEFT JOIN LATERAL (SELECT min(at) AS since FROM app.presence_events WHERE tenant_id=p.tenant_id AND person_id=p.id
           AND area=$2 AND type='in' AND (exit.at IS NULL OR (at,seq)>(exit.at,exit.seq))) visit ON last.type='in'
         WHERE p.tenant_id=$1 AND p.active ORDER BY last.at DESC,last.seq DESC`,
            [presenceTenant, area],
          )
        ).rows;
        const inside = [],
          outside = [];
        for (const person of rows) {
          const entry = {
            ...summary(person),
            photo: photoUrl(base, person),
            last_event_at: person.last_at,
          };
          if (person.last_type === "in")
            inside.push({ ...entry, since: person.since });
          else outside.push(entry);
        }
        return {
          area,
          count: inside.length,
          inside,
          outside,
          now: new Date().toISOString(),
        };
      }),
    );
    routes.get("/api/events", route, async (req) =>
      run(req, false, async (c) => {
        const q = query(req);
        const from = q.get("from"),
          to = q.get("to"),
          ref = q.get("person_id");
        const start = from ? new Date(bound(from, false, "from")) : null;
        const end = to ? new Date(bound(to, true, "to")) : null;
        const person = ref ? await personByRef(c, ref) : undefined;
        if (ref && !person) return { events: [] };
        const events = await rangedEvents(
          c,
          q.get("area") || null,
          person?.id,
          start,
          end,
          numberParam(
            q.get("limit") === "0" ? null : q.get("limit"),
            50,
            1,
            500,
          ),
          numberParam(q.get("offset"), 0, 0, 100000),
        );
        return {
          events: events.map(({ owner, ...event }) =>
            responseEvent(event, owner),
          ),
        };
      }),
    );
    routes.post(
      "/api/events",
      { ...route, onRequest: protect(true), bodyLimit: jsonLimit },
      async (req) => {
        const record = body(req, "invalid JSON body");
        return run(req, true, (c) => writeEvent(c, record));
      },
    );
    routes.get("/api/stats", route, async (req) =>
      run(req, false, async (c) => {
        const q = query(req);
        const group = (q.get("group") || "day").toLowerCase();
        if (group !== "day" && group !== "week" && group !== "month")
          return invalid("group must be day|week|month");
        const area = cleanArea(q.get("area"), "") ?? invalid("invalid area");
        const type = (q.get("type") || "in").toLowerCase();
        const to = q.get("to") || spDay(Date.now());
        const end = bound(to, true, "from/to");
        let from: string;
        try {
          from =
            q.get("from") ||
            spAddDays(
              to.slice(0, 10),
              group === "day" ? -29 : group === "week" ? -83 : -179,
            );
        } catch {
          return invalid("invalid from/to");
        }
        const start = bound(from, false, "from/to");
        const ref = q.get("person_id"),
          person = ref ? await personByRef(c, ref) : undefined;
        const aggregate = statsAccumulator(group, type);
        if (start < end && (!ref || person)) {
          for (const event of await rangedEvents(
            c,
            area || null,
            person?.id,
            new Date(start),
            new Date(end),
            null,
            0,
            type,
          ))
            aggregate.add(
              event.at.getTime(),
              event.type,
              publicId(event.owner),
              event.owner.name,
            );
        }
        return aggregate.result(
          area || null,
          from,
          to,
          start,
          end,
          numberParam(q.get("person_page"), 1, 1, 100000),
        );
      }),
    );
    routes.get("/api/members", route, async (req) =>
      run(req, false, async (c) => {
        const q = query(req);
        const since = q.get("updated_since");
        const start = since ? new Date(since) : null;
        if (start && !Number.isFinite(start.getTime()))
          return invalid("updated_since inválido (use ISO 8601)");
        const active = q.get("active");
        if (active !== null && !["true", "false"].includes(active))
          return invalid("active deve ser true ou false");
        const kind = q.get("kind") || null;
        if (kind && kind !== "all" && !kinds.includes(kind))
          return invalid(`kind deve ser: ${kinds.join(", ")}, all`);
        const people = (
          await c.query<
            Person & { last_at: Date | null; last_type: string | null }
          >(
            `SELECT p.*,last.at AS last_at,last.type AS last_type FROM app.presence_people p
         LEFT JOIN LATERAL (SELECT at,type FROM app.presence_events WHERE tenant_id=p.tenant_id AND person_id=p.id
           AND area=$5 AND type IN ('in','out') ORDER BY at DESC,seq DESC LIMIT 1) last ON true
         WHERE p.tenant_id=$1 AND ($2::timestamptz IS NULL OR updated_at>$2)
           AND ($3::boolean IS NULL OR active=$3)
           AND (CASE WHEN $4::text IS NULL THEN kind IN ('member','staff') ELSE $4='all' OR kind=$4 END)
         ORDER BY name_key,id LIMIT 5000`,
            [presenceTenant, start, active, kind, frontDoor],
          )
        ).rows;
        return people.map((p) =>
          member(base, p, p.last_at, p.last_type === "in"),
        );
      }),
    );
    routes.get<{ Params: { ref: string } }>(
      "/api/members/:ref",
      route,
      async (req) =>
        run(req, false, async (c) => {
          const person =
            (await personByFace(c, req.params.ref)) ??
            (await personByRef(c, req.params.ref)) ??
            notFound();
          const last = await lastMovement(c, person.id, frontDoor);
          return member(base, person, last?.at ?? null, last?.type === "in");
        }),
    );
    const write = async (
      req: FastifyRequest<{ Params: { ref?: string } }>,
      reply: FastifyReply,
    ) => {
      const data = body(req, "JSON inválido");
      const encoding = Object.hasOwn(data, "foto_base64")
        ? data.foto_base64
        : data.photo_base64;
      const ref = req.params?.ref;
      const result =
        typeof encoding === "string" && encoding.trim()
          ? await upload(
              Buffer.from(
                encoding.trim().replace(/^data:[^,]*,/, ""),
                "base64",
              ),
              (photo) =>
                run(req, true, (c) => saveMember(c, base, data, ref, photo)),
            )
          : await run(req, true, (c) => saveMember(c, base, data, ref));
      return reply.code(result.created ? 201 : 200).send(result);
    };
    routes.post<{ Params: { ref?: string } }>(
      "/api/members",
      { ...route, bodyLimit: jsonLimit },
      write,
    );
    routes.put<{ Params: { ref?: string } }>(
      "/api/members/:ref",
      { ...route, bodyLimit: jsonLimit },
      write,
    );
    routes.get<{ Params: { id: string } }>(
      photoPath,
      route,
      async (req, reply) => {
        const photo = await run(
          req,
          false,
          async (c) =>
            (
              await c.query<Photo>(
                `SELECT ph.object_key AS key,ph.mime FROM app.presence_people p JOIN app.presence_person_photos ph
         ON p.tenant_id=ph.tenant_id AND p.id=ph.person_id
         WHERE p.tenant_id=$1 AND (p.id::text=$2 OR p.source_uuid=$2) ORDER BY ph.updated_at DESC LIMIT 1`,
                [presenceTenant, req.params.id],
              )
            ).rows[0],
        );
        if (
          !photo ||
          !["image/jpeg", "image/png", "image/webp"].includes(photo.mime)
        )
          return reply.code(404).type("text/plain").send("not found");
        const etag = `"${createHash("sha256").update(photo.key).digest("hex")}"`;
        reply.headers({
          "cache-control": "private, no-cache",
          etag,
          "x-content-type-options": "nosniff",
        });
        if (
          header(req, "if-none-match")
            .split(",")
            .some((tag) => ["*", etag].includes(tag.trim().replace(/^W\//, "")))
        )
          return reply.code(304).send();
        const bytes = await presenceObjects().get(photo.key);
        return bytes
          ? reply.type(photo.mime).send(bytes)
          : reply.code(404).type("text/plain").send("not found");
      },
    );
    routes.post<{ Params: { id: string } }>(
      photoPath,
      { ...route, bodyLimit: photoLimit },
      async (req) => {
        if (!Buffer.isBuffer(req.body)) return invalid(invalidPhoto);
        return upload(req.body, (photo) =>
          run(req, true, async (c) => {
            const person = (await personByRef(c, req.params.id)) ?? notFound();
            await savePhoto(c, person, photo);
            return { ok: true };
          }),
        );
      },
    );
    routes.delete<{ Params: { id: string } }>(photoPath, route, async (req) =>
      run(req, true, async (c) => {
        const person = await personByRef(c, req.params.id);
        if (person) await savePhoto(c, person);
        return { ok: true };
      }),
    );
  });
}

function query(req: FastifyRequest) {
  return new URLSearchParams(req.url.split("?", 2)[1]);
}

async function rangedEvents(
  c: pg.PoolClient,
  area: string | null,
  person: string | undefined,
  start: Date | null,
  end: Date | null,
  limit: number | null,
  offset: number,
  statsType?: string,
) {
  return (
    await c.query<PresenceEvent & { owner: Person }>(
      `SELECT e.*,jsonb_build_object('id',p.id,'source_uuid',p.source_uuid,'name',p.name,
       'facial_id',p.facial_id,'kind',p.kind) AS owner FROM app.presence_events e JOIN app.presence_people p
       ON (p.tenant_id,p.id)=(e.tenant_id,e.person_id)
     WHERE e.tenant_id=$1 AND ($2::text IS NULL OR e.area=$2) AND ($3::uuid IS NULL OR e.person_id=$3)
       AND ($4::timestamptz IS NULL OR e.at >= $4) AND ($5::timestamptz IS NULL OR e.at < $5)
       AND ($8::text IS NULL OR e.type IN ($8,'denied'))
     ORDER BY e.at DESC,e.seq DESC LIMIT $6 OFFSET $7`,
      [presenceTenant, area, person, start, end, limit, offset, statsType],
    )
  ).rows;
}
