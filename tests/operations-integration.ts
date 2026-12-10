import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { FastifyInstance, InjectOptions } from "fastify";
import type pg from "pg";
import { localToken, oidcActor } from "../packages/auth/index.ts";
import { secret, transaction } from "../packages/database/index.ts";
import { applicationId } from "../packages/frontend-contracts/founder-village-app/index.ts";
import { adminBase, tenantId } from "../services/api/operations.ts";

export async function exerciseOperations(
  app: FastifyInstance,
  migration: pg.Pool,
) {
  const [owner, member, otherTenant, otherPerson, company] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ] as const;
  const ownerActor = oidcActor(secret("OIDC_ISSUER"), owner);
  const memberActor = oidcActor(secret("OIDC_ISSUER"), member);
  const slug = "r10-" + randomUUID().slice(0, 12);
  const settings = {
    BANCO_BOT_KEY: "synthetic-bot-fixture-not-for-use",
    BANCO_FACE_KEY: "synthetic-face-fixture-not-for-use",
    BANCO_BOT_SLUGS: slug,
    BANCO_FACE_SLUGS: slug,
    PRESENCE_ONBOARDING_ORIGIN: "https://synthetic.fv.test",
  };
  const original = Object.fromEntries(
    Object.keys(settings).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, settings);
  const personIds: string[] = [];
  const faceClock = randomUUID();
  try {
    await transaction(migration, async (c) => {
      await c.query(
        "INSERT INTO app.tenants(id,name) VALUES ($1,'R-10 app fixture'),($2,'R-10 unrelated fixture') ON CONFLICT DO NOTHING",
        [tenantId, otherTenant],
      );
      await c.query(
        "INSERT INTO app.memberships(tenant_id,actor) VALUES($1,$2),($1,$3)",
        [tenantId, ownerActor, memberActor],
      );
      await c.query(
        "INSERT INTO app.members(id,tenant_id,actor,full_name,email) VALUES($1,$3,$4,'R-10 owner',$6),($2,$3,$5,'R-10 member',$7)",
        [
          owner,
          member,
          tenantId,
          ownerActor,
          memberActor,
          owner + "@example.test",
          member + "@example.test",
        ],
      );
      const { rows } = await c.query(
        "SELECT id FROM app.companies WHERE tenant_id=$1 AND slug='founder-village'",
        [tenantId],
      );
      const id = rows[0]?.id ?? company;
      if (id === company)
        await c.query(
          "INSERT INTO app.companies(id,tenant_id,founder_id,name,slug) VALUES($1,$2,$3,'Founder Village','founder-village')",
          [company, tenantId, owner],
        );
      await c.query(
        "INSERT INTO app.company_memberships(id,tenant_id,company_id,member_id,role,status) VALUES(gen_random_uuid(),$1,$2,$3,'owner','active')",
        [tenantId, id, owner],
      );
      await c.query(
        "INSERT INTO app.presence_people(id,tenant_id,name,kind,active) VALUES($1,$2,'Not this tenant','member',true)",
        [otherPerson, otherTenant],
      );
    });
    const headers = {
      "x-application-id": applicationId,
      "x-tenant-id": tenantId,
      authorization: `Bearer ${await localToken(owner)}`,
    };
    const crm = adminBase + "/crm",
      atlas = crm + "/atlas",
      banco = adminBase + "/banco";
    const call = async (
      method: InjectOptions["method"],
      url: string,
      status: number,
      payload?: object,
      override: Record<string, string> = headers,
    ) => {
      const response = await app.inject({
        method,
        url,
        payload,
        headers: override,
      });
      assert.equal(
        response.statusCode,
        status,
        `${method} ${url}: ${response.body}`,
      );
      return response.body ? response.json() : null;
    };
    await call("GET", crm + "/agora", 401, undefined, {});
    for (const url of [crm + "/people", atlas + "/agenda", banco + "/people"]) {
      await call("GET", url, 403, undefined, {
        ...headers,
        authorization: `Bearer ${await localToken(member)}`,
      });
      await call("GET", url, 403, undefined, {
        ...headers,
        "x-tenant-id": otherTenant,
      });
    }
    const { person } = await call("POST", crm + "/people", 201, {
      name: "Synthetic person",
      kind: "member",
    });
    personIds.push(person.id);
    await call("POST", crm + "/checkin", 404, {
      personId: otherPerson,
      type: "in",
    });
    const { row } = await call("POST", crm + "/checkin", 200, {
      personId: person.id,
      type: "in",
    });
    assert(
      (await call("GET", crm + "/agora", 200)).rows.some(
        (entry: { id: string }) => entry.id === row.id,
      ),
    );
    await call("PATCH", crm + "/visits/" + row.id, 200, {
      details: { reason: "other" },
    });
    const { row: exit } = await call("POST", crm + "/checkin", 200, {
      personId: person.id,
      type: "out",
    });
    const followingId = randomUUID();
    const checkout = Date.parse(exit.at);
    await migration.query(
      `INSERT INTO app.presence_events(id,tenant_id,person_id,seq,area,type,at)
      SELECT $1,$2,$3,max(seq)+1,'front-door','in',$4 FROM app.presence_events WHERE tenant_id=$2`,
      [followingId, tenantId, person.id, new Date(checkout + 1000)],
    );
    await call("PATCH", crm + "/visits/" + row.id, 400, {
      exitAt: checkout + 2000,
    });
    await call("PATCH", crm + "/visits/" + row.id, 200, {
      exitAt: checkout + 500,
    });
    await migration.query(
      "DELETE FROM app.presence_events WHERE tenant_id=$1 AND id=$2",
      [tenantId, followingId],
    );
    const historyDate = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Sao_Paulo",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
    const historyUrl =
      crm +
      `/history?from=${historyDate}&to=${historyDate}&person_id=${person.id}`;
    await call("DELETE", crm + "/people/" + person.id, 200);
    const history = await call("GET", historyUrl, 200);
    assert.equal(history.event_total, 1);
    assert.deepEqual(history.totals, { movements: 1, denied: 0, people: 1 });
    assert.equal(typeof history.events[0].at, "number");
    assert.equal(
      (await call("GET", crm + "/visits/" + row.id, 200)).exit.id,
      exit.id,
    );
    await call("DELETE", crm + "/visits/" + row.id, 409);
    await call("DELETE", crm + "/visits/" + row.id, 200, {
      expectedExitId: exit.id,
      also_delete_guest: false,
    });
    assert.equal((await call("GET", historyUrl, 200)).event_total, 0);
    await migration.query(
      `INSERT INTO app.presence_face_clock_ins
       (id,tenant_id,event_uid,person_id,facial_id,slug,sp_day,clock_hhmm,status,attempts,hub_status,last_error,created_at,updated_at)
       VALUES ($1,$2,$1::uuid::text,$3,'synthetic-face',$4,$5,'10:00','failed_request',5,422,'hub_422',now(),now())`,
      [faceClock, tenantId, person.id, slug, historyDate],
    );
    await call("POST", crm + "/face-clocks/" + faceClock + "/retry", 200);
    assert.deepEqual(
      (
        await migration.query(
          "SELECT status,attempts,hub_status,last_error FROM app.presence_face_clock_ins WHERE id=$1",
          [faceClock],
        )
      ).rows[0],
      { status: "pending", attempts: 0, hub_status: null, last_error: null },
    );
    const { person: guest } = await call("POST", crm + "/people", 201, {
      name: "Synthetic guest",
      kind: "guest",
    });
    personIds.push(guest.id);
    const registration = randomUUID();
    await migration.query(
      `INSERT INTO app.presence_registered_guests(id,tenant_id,person_id,first_name,last_name,email,reason)
      VALUES ($3,$1,$2,'Synthetic','Guest','old@example.test','other')`,
      [tenantId, guest.id, registration],
    );
    await call("PATCH", crm + "/guests/" + registration, 200, {
      lastName: "Corrected",
    });
    const picker = await call(
      "GET",
      crm + "/people/picker?q=Synthetic%20Corrected",
      200,
    );
    assert.ok(
      picker.people.some(
        (candidate: { id: string }) => candidate.id === guest.id,
      ),
    );
    const { row: guestEntry } = await call("POST", crm + "/checkin", 200, {
      personId: guest.id,
      type: "in",
    });
    const profile = {
      firstName: "Synthetic",
      lastName: "Visitor",
      email: "visitor@example.test",
      whatsapp: "",
    };
    const guestVisit = crm + "/visits/" + guestEntry.id;
    await call("PATCH", guestVisit, 200, { profile });
    assert.deepEqual((await call("GET", guestVisit, 200)).profile, profile);
    await migration.query(
      `INSERT INTO app.presence_events(id,tenant_id,person_id,seq,area,type,at)
      SELECT gen_random_uuid(),$1,$2,highest+n,'crowded','in',now()
      FROM (SELECT max(seq) AS highest FROM app.presence_events WHERE tenant_id=$1) AS baseline
      CROSS JOIN generate_series(1,5001) AS n`,
      [tenantId, person.id],
    );
    const filtered = await call(
      "GET",
      crm +
        `/history?from=${historyDate}&to=${historyDate}&person_id=${guest.id}`,
      200,
    );
    assert.equal(filtered.event_total, 1);
    assert.ok(filtered.areas.includes("crowded"));
    const { person: admit, url } = await call(
      "POST",
      crm + "/memberships",
      201,
      {
        name: "Synthetic admission",
        email: owner + "@example.test",
        tier: "other",
        source: "manual",
        endsAt: null,
      },
    );
    personIds.push(admit.id);
    assert.equal(new URL(url).pathname.split("/")[1], "onboarding");
    await call(
      "POST",
      crm + `/memberships/${admit.id}/onboarding-reset`,
      200,
      {},
    );
    assert.deepEqual(
      (
        await migration.query(
          "SELECT used_at IS NULL AS current FROM app.presence_onboarding_invites WHERE tenant_id=$1 AND person_id=$2 ORDER BY current",
          [tenantId, admit.id],
        )
      ).rows,
      [{ current: false }, { current: true }],
    );
    const staged = await call("POST", atlas + "/imports", 200, {
      fileName: "synthetic-atlas.json",
      payload: JSON.stringify({
        m: {
          alpha: { notes: "Imported synthetic notes" },
          beta: { status: "met" },
        },
        intros: { "alpha|beta": true },
      }),
    });
    const detail = await call(
      "GET",
      atlas + "/imports/" + staged.importId,
      200,
    );
    assert(detail.rows.every((p: { person: unknown }) => p.person === null));
    await call(
      "POST",
      atlas + "/import-rows/" + detail.rows[0].rowId + "/match",
      200,
      { personId: person.id, overwrite: false },
    );
    await call(
      "POST",
      atlas + "/import-rows/" + detail.rows[1].rowId + "/match",
      409,
      { personId: person.id, overwrite: false },
    );
    await call(
      "POST",
      atlas + "/import-rows/" + detail.rows[1].rowId + "/match",
      200,
      { personId: admit.id, overwrite: false },
    );
    assert(
      (await call("GET", atlas + "/people/" + person.id, 200)).intros.some(
        (intro: { source: string }) => intro.source === "atlas_import",
      ),
    );
    assert.equal(
      (await call("GET", atlas + "/people/" + person.id, 200)).relationship
        .notes,
      "Imported synthetic notes",
    );
    await call("POST", banco + "/people", 200, {
      slug,
      name: "Synthetic staff",
      dailyTargetMinutes: 480,
      startDate: historyDate,
    });
    await call(
      "POST",
      "/api/bot/clock",
      401,
      { slug, action: "in" },
      { "x-bot-key": settings.BANCO_FACE_KEY },
    );
    await call(
      "POST",
      "/api/bot/clock",
      200,
      { slug, action: "in" },
      { "x-bot-key": settings.BANCO_BOT_KEY },
    );
    await call(
      "POST",
      "/api/face/clock",
      409,
      { slug, date: historyDate, at: "10:00" },
      { "x-face-key": settings.BANCO_FACE_KEY },
    );
    assert.equal(
      (
        await call("GET", "/api/bot/status?slug=" + slug, 200, undefined, {
          "x-bot-key": settings.BANCO_BOT_KEY,
        })
      ).open_shift,
      true,
    );
    assert.equal(
      (await call("GET", banco + "/people/" + slug, 200)).audits[0].actorType,
      "bot",
    );
    const bancoEntry = banco + "/people/" + slug + "/entry";
    await call("PUT", bancoEntry, 409, {
      entryDate: historyDate,
      expectedUpdatedAt: null,
    });
    const edited = await call("PUT", bancoEntry, 200, {
      entryDate: historyDate,
      entrada1: "09:00",
      payMinutes: 30,
    });
    assert.equal(edited.entry.pay_minutes, 30);
    await call("PUT", bancoEntry, 200, {
      entryDate: historyDate,
      entrada1: "09:00",
      expectedUpdatedAt: edited.entry.updated_at,
    });
    await call("PUT", bancoEntry, 409, {
      entryDate: historyDate,
      expectedUpdatedAt: edited.entry.updated_at,
    });
    assert.deepEqual(
      (
        await migration.query(
          "SELECT action,actor FROM app.presence_admin_audits WHERE tenant_id=$1 AND person_ref=$2 ORDER BY at",
          [tenantId, person.id],
        )
      ).rows.map((entry) => [entry.action, entry.actor]),
      [
        "person_create",
        "visit_create",
        "visit_update",
        "visit_create",
        "visit_update",
        "person_delete",
        "visit_delete",
        "face_clock_retry",
      ].map((action) => [action, ownerActor]),
    );
  } finally {
    for (const [key, value] of Object.entries(original))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    await transaction(migration, async (c) => {
      await c.query(
        "DELETE FROM app.presence_face_clock_ins WHERE tenant_id=$1 AND id=$2",
        [tenantId, faceClock],
      );
      for (const table of [
        "presence_atlas_audits",
        "presence_atlas_import_intros",
        "presence_atlas_import_rows",
        "presence_atlas_imports",
        "presence_atlas_intros",
        "presence_atlas_relationships",
      ]) {
        const where =
          table === "presence_atlas_import_intros" ||
          table === "presence_atlas_import_rows"
            ? "import_id IN (SELECT id FROM app.presence_atlas_imports WHERE tenant_id=$1 AND created_by=$2)"
            : table === "presence_atlas_audits"
              ? "actor_member_id=$2"
              : table === "presence_atlas_relationships"
                ? "updated_by=$2"
                : "created_by=$2";
        await c.query(
          `DELETE FROM app.${table} WHERE tenant_id=$1 AND ${where}`,
          [tenantId, owner],
        );
      }
      for (const table of [
        "presence_events",
        "presence_onboarding_invites",
        "presence_registered_guests",
      ])
        await c.query(
          `DELETE FROM app.${table} WHERE tenant_id=$1 AND person_id=ANY($2::uuid[])`,
          [tenantId, personIds],
        );
      for (const table of [
        "presence_admin_audits",
        "presence_admission_audits",
      ])
        await c.query(
          `DELETE FROM app.${table} WHERE tenant_id=$1 AND actor=$2`,
          [tenantId, ownerActor],
        );
      for (const table of ["banco_audits", "banco_entries", "banco_people"])
        await c.query(
          `DELETE FROM app.${table} WHERE tenant_id=$1 AND ${table === "banco_people" ? "slug" : "person_slug"}=$2`,
          [tenantId, slug],
        );
      await c.query(
        "DELETE FROM app.presence_people WHERE (tenant_id=$1 AND id=ANY($2::uuid[])) OR tenant_id=$3",
        [tenantId, personIds, otherTenant],
      );
      await c.query(
        "DELETE FROM app.company_memberships WHERE tenant_id=$1 AND member_id=$2",
        [tenantId, owner],
      );
      await c.query("DELETE FROM app.companies WHERE tenant_id=$1 AND id=$2", [
        tenantId,
        company,
      ]);
      await c.query(
        "DELETE FROM app.members WHERE tenant_id=$1 AND id=ANY($2::uuid[])",
        [tenantId, [owner, member]],
      );
      await c.query(
        "DELETE FROM app.memberships WHERE tenant_id=$1 AND actor=ANY($2::text[])",
        [tenantId, [ownerActor, memberActor]],
      );
      await c.query("DELETE FROM app.tenants WHERE id=$1", [otherTenant]);
    });
  }
}
