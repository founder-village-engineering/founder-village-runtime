import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import Fastify, { type FastifyInstance, type InjectOptions } from "fastify";
import type pg from "pg";
import { hash, localToken, oidcActor } from "../packages/auth/index.ts";
import { secret, transaction } from "../packages/database/index.ts";
import { applicationId } from "../packages/frontend-contracts/founder-village-app/index.ts";
import { adminBase, tenantId } from "../services/api/operations.ts";
import { registerHouse } from "../services/api/presence/house.ts";
import { registerOnboarding } from "../services/api/presence/onboarding.ts";

export async function exerciseOperations(
  app: FastifyInstance,
  api: pg.Pool,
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
  const retrySlug = slug + "-retry";
  const images = new Map<string, Buffer>();
  const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const storage = createServer(async (req, res) => {
    const key = req.url!.split("?", 1)[0]!;
    if (req.method === "PUT") {
      const parts: Buffer[] = [];
      for await (const chunk of req) parts.push(chunk);
      images.set(key, Buffer.concat(parts));
      res.end();
    } else if (req.method === "GET" && images.has(key)) {
      const body = images.get(key)!;
      res.setHeader("content-type", "image/jpeg");
      res.setHeader("content-length", body.length);
      res.end(body);
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise<void>((resolve) => storage.listen(0, "127.0.0.1", resolve));
  const address = storage.address();
  assert(address && typeof address !== "string");
  const settings = {
    BANCO_BOT_KEY: "synthetic-bot-fixture-not-for-use",
    BANCO_FACE_KEY: "synthetic-face-fixture-not-for-use",
    BANCO_BOT_SLUGS: slug,
    BANCO_FACE_SLUGS: [slug, retrySlug].join(","),
    OBJECT_BUCKET: "test-directory",
    OBJECT_REGION: "us-east-1",
    OBJECT_ENDPOINT: `http://127.0.0.1:${address.port}`,
    OBJECT_ACCESS_KEY: randomUUID(),
    OBJECT_SECRET_KEY: randomUUID(),
    PRESENCE_ONBOARDING_SELFIE_BUCKET: "test-selfies",
    PRESENCE_ONBOARDING_ORIGIN: "https://synthetic.fv.test",
  };
  const original = Object.fromEntries(
    Object.keys(settings).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, settings);
  const presence = Fastify();
  const houseKey = randomUUID();
  registerHouse(presence, api, {
    origin: settings.PRESENCE_ONBOARDING_ORIGIN,
    key: houseKey,
  });
  registerOnboarding(presence, api, {
    origin: settings.PRESENCE_ONBOARDING_ORIGIN,
    secret: randomBytes(32).toString("hex"),
  });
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
        remoteAddress: "127.0.0.2",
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
      email: "primary@example.test",
      emailAliases: ["ALTERNATE@example.test"],
      facialAliases: ["synthetic-directory-face"],
    });
    personIds.push(person.id);
    assert.equal(person.personId, person.id);
    assert.deepEqual(person.emailAliases, ["alternate@example.test"]);
    assert.deepEqual(person.facialAliases, ["synthetic-directory-face"]);
    assert.equal(person.hasPhoto, false);
    const { people } = await call(
      "GET",
      crm + "/people?q=Synthetic%20person",
      200,
    );
    assert(
      people.some(
        (p: { personId: string; emailAliases: string[] }) =>
          p.personId === person.id &&
          p.emailAliases.includes("alternate@example.test"),
      ),
    );
    const updated = await call("PATCH", crm + "/people/" + person.id, 200, {
      emailAliases: [],
      facialAliases: [],
    });
    assert.deepEqual(updated.person.emailAliases, []);
    assert.deepEqual(updated.person.facialAliases, []);
    const { person: linkTarget } = await call("POST", crm + "/people", 201, {
      name: "Synthetic link target",
      kind: "member",
    });
    personIds.push(linkTarget.id);
    const placeholderFace = randomUUID();
    const { person: placeholder } = await call("POST", crm + "/people", 201, {
      name: "Synthetic placeholder",
      kind: "unknown",
      facialId: placeholderFace,
    });
    personIds.push(placeholder.id);
    await call("POST", crm + `/people/${placeholder.id}/link`, 200, {
      targetId: linkTarget.id,
    });
    assert.deepEqual(
      (
        await migration.query(
          "SELECT active,facial_id FROM app.presence_people WHERE tenant_id=$1 AND id=$2",
          [tenantId, placeholder.id],
        )
      ).rows,
      [{ active: false, facial_id: null }],
    );
    const doorEvent = await presence.inject({
      method: "POST",
      url: "/api/events",
      headers: { authorization: `Bearer ${houseKey}` },
      payload: { facial_id: placeholderFace, type: "entry" },
    });
    assert.equal(doorEvent.statusCode, 200, doorEvent.body);
    const recorded = doorEvent.json();
    if (recorded.unknown_person) personIds.push(recorded.event.person_id);
    assert.equal(recorded.event.person_id, linkTarget.id);
    const photoUrl = crm + "/people/" + person.id + "/photo";
    for (const version of [1, 2]) {
      const uploaded = await app.inject({
        method: "POST",
        url: photoUrl,
        payload: image,
        headers: { ...headers, "content-type": "image/jpeg" },
      });
      assert.equal(uploaded.statusCode, 200, uploaded.body);
      assert.equal(uploaded.json().photoVersion, version);
    }
    const download = await app.inject({
      method: "GET",
      url: photoUrl,
      headers,
    });
    assert.equal(download.statusCode, 200, download.body);
    assert.deepEqual(download.rawPayload, image);
    await call("DELETE", photoUrl, 200);
    await call("GET", photoUrl, 404);
    assert.equal(images.size, 2);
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
    assert(
      (await call("GET", crm + "/agora", 200)).rows.some(
        (event: { id: string; type: string }) =>
          event.id === exit.id && event.type === "out",
      ),
    );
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
    await call("POST", banco + "/people", 200, {
      slug: retrySlug,
      name: "Synthetic retry staff",
      dailyTargetMinutes: 480,
      startDate: historyDate,
    });
    await migration.query(
      `INSERT INTO app.presence_face_clock_ins
       (id,tenant_id,event_uid,person_id,facial_id,slug,sp_day,clock_hhmm,status,attempts,hub_status,last_error,created_at,updated_at)
       VALUES ($1,$2,$1::uuid::text,$3,'synthetic-face',$4,$5,'10:00','failed_request',5,422,'hub_422',now(),now())`,
      [faceClock, tenantId, person.id, retrySlug, historyDate],
    );
    assert(
      (await call("GET", crm + "/face-clocks", 200)).rows.some(
        (clock: { id: string; retryable: boolean }) =>
          clock.id === faceClock && clock.retryable,
      ),
    );
    const retried = await call(
      "POST",
      crm + "/face-clocks/" + faceClock + "/retry",
      200,
    );
    assert.equal(retried.row.status, "ok");
    assert.equal(retried.row.retryable, false);
    assert.equal(retried.row.clockHhmm, "10:00");
    assert.deepEqual(
      (
        await migration.query(
          "SELECT status,attempts,hub_status,last_error FROM app.presence_face_clock_ins WHERE id=$1",
          [faceClock],
        )
      ).rows[0],
      { status: "ok", attempts: 5, hub_status: null, last_error: null },
    );
    await call("POST", crm + "/face-clocks/" + faceClock + "/retry", 409);
    assert.equal(
      (
        await migration.query(
          "SELECT left(entrada1::text,5) AS entrada FROM app.banco_entries WHERE tenant_id=$1 AND person_slug=$2 AND entry_date=$3",
          [tenantId, retrySlug, historyDate],
        )
      ).rows[0].entrada,
      "10:00",
    );
    await call("PUT", banco + "/people/" + retrySlug + "/entry", 200, {
      entryDate: historyDate,
      entrada1: "10:00",
      saida1: "12:00",
    });
    await migration.query(
      "UPDATE app.presence_face_clock_ins SET status='failed_request',clock_hhmm='10:15' WHERE id=$1",
      [faceClock],
    );
    const stale = await call(
      "POST",
      crm + "/face-clocks/" + faceClock + "/retry",
      200,
    );
    assert.equal(stale.row.status, "duplicate");
    assert.equal(
      (
        await migration.query(
          "SELECT entrada2 FROM app.banco_entries WHERE tenant_id=$1 AND person_slug=$2 AND entry_date=$3",
          [tenantId, retrySlug, historyDate],
        )
      ).rows[0].entrada2,
      null,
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
    await migration.query(
      "UPDATE app.presence_people SET phone='+12025550101',phone_e164='+12025550101' WHERE tenant_id=$1 AND id=$2",
      [tenantId, guest.id],
    );
    const guestContacts = async () =>
      (
        await migration.query(
          "SELECT name,full_name,email,phone,phone_e164 FROM app.presence_people WHERE tenant_id=$1 AND id=$2",
          [tenantId, guest.id],
        )
      ).rows[0];
    await call("PATCH", crm + "/guests/" + registration, 200, {
      email: "Corrected@example.test",
    });
    assert.deepEqual(await guestContacts(), {
      name: "Synthetic Corrected",
      full_name: "Synthetic Corrected",
      email: "corrected@example.test",
      phone: "+12025550101",
      phone_e164: "+12025550101",
    });
    await call("PATCH", crm + "/guests/" + registration, 200, {
      whatsapp: "+1 (202) 555-0101",
    });
    assert.equal((await guestContacts()).phone_e164, "+12025550101");
    await call("PATCH", crm + "/guests/" + registration, 200, {
      whatsapp: "+12025550102",
    });
    assert.deepEqual(await guestContacts(), {
      name: "Synthetic Corrected",
      full_name: "Synthetic Corrected",
      email: "corrected@example.test",
      phone: "+12025550102",
      phone_e164: "+12025550102",
    });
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
    assert.equal((await call("GET", guestVisit, 200)).personDeletable, true);
    const aliasId = randomUUID();
    await migration.query(
      "INSERT INTO app.presence_person_facial_ids(id,tenant_id,person_id,facial_id) VALUES($1,$2,$3,'synthetic-protected-face')",
      [aliasId, tenantId, guest.id],
    );
    try {
      assert.equal((await call("GET", guestVisit, 200)).personDeletable, false);
      await call("DELETE", guestVisit, 409, { also_delete_guest: true });
    } finally {
      await migration.query(
        "DELETE FROM app.presence_person_facial_ids WHERE id=$1",
        [aliasId],
      );
    }
    await call("DELETE", guestVisit, 200, { also_delete_guest: true });
    await call("GET", guestVisit, 404);
    assert.equal(
      (
        await migration.query(
          "SELECT 1 FROM app.presence_people WHERE tenant_id=$1 AND id=$2",
          [tenantId, guest.id],
        )
      ).rowCount,
      0,
    );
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
    const listing = await call(
      "GET",
      crm + "/memberships?status=pending_photo",
      200,
    );
    const listed = listing.page.find(
      (row: { personId: string }) => row.personId === admit.id,
    );
    assert.equal(listed.paymentEligible, true);
    assert.equal(listed.doorStatus, "not_confirmed");
    assert.equal(typeof listed.startsAt, "number");
    personIds.push(admit.id);
    assert.equal(new URL(url).pathname.split("/")[1], "onboarding");
    const tokenOf = (url: string) => new URL(url).pathname.split("/")[2]!;
    const onboard = (action: string, token: string, cookie?: string) =>
      presence.inject({
        method: "POST",
        url: "/api/onboarding",
        headers: {
          host: new URL(settings.PRESENCE_ONBOARDING_ORIGIN).host,
          origin: settings.PRESENCE_ONBOARDING_ORIGIN,
          ...(cookie ? { cookie } : {}),
        },
        payload: { action, token },
      });
    const startOnboarding = async (token: string) => {
      const started = await onboard("start", token);
      assert.equal(started.statusCode, 200, started.body);
      const cookie = String(started.headers["set-cookie"]).split(";", 1)[0];
      assert.equal(
        (await onboard("view", token, cookie)).json().state,
        "active",
      );
      return cookie;
    };
    const replacementFor = async (source: string) => {
      const token = [randomBytes(32), randomBytes(32)]
        .map((part) => part.toString("base64url"))
        .join(".");
      const result = await migration.query(
        `INSERT INTO app.presence_onboarding_replacement_invites
         (id,tenant_id,source_invite_id,source_token_hash,token_hash,expires_at)
         SELECT gen_random_uuid(),tenant_id,id,token_hash,$4,now()+interval '1 day'
         FROM app.presence_onboarding_invites WHERE tenant_id=$1 AND person_id=$2 AND token_hash=$3`,
        [tenantId, admit.id, hash(source), hash(token)],
      );
      assert.equal(result.rowCount, 1);
      return token;
    };
    const initial = tokenOf(url);
    const initialCookie = await startOnboarding(initial);
    const unusedReplacement = await replacementFor(initial);
    assert.deepEqual((await onboard("view", unusedReplacement)).json(), {
      state: "start",
    });
    const reset = await call(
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
    assert.deepEqual((await onboard("view", initial, initialCookie)).json(), {
      state: "invalid",
    });
    assert.equal((await onboard("start", unusedReplacement)).statusCode, 404);
    const resetToken = tokenOf(reset.url);
    assert.deepEqual((await onboard("view", resetToken)).json(), {
      state: "start",
    });
    const activeReplacement = await replacementFor(resetToken);
    const replacementCookie = await startOnboarding(activeReplacement);
    const regenerated = await call(
      "POST",
      crm + `/memberships/${admit.id}/onboarding-link`,
      200,
      {},
    );
    assert.equal((await onboard("start", resetToken)).statusCode, 404);
    assert.deepEqual(
      (await onboard("view", activeReplacement, replacementCookie)).json(),
      { state: "invalid" },
    );
    await startOnboarding(tokenOf(regenerated.url));
    images.set("/test-selfies/synthetic-review", image);
    await migration.query(
      "UPDATE app.presence_people SET admission_status='photo_review',selfie_object_key='synthetic-review' WHERE tenant_id=$1 AND id=$2",
      [tenantId, admit.id],
    );
    const review = (
      await call("GET", crm + "/memberships/photo-review", 200)
    ).page.find((row: { personId: string }) => row.personId === admit.id);
    assert.equal(
      (await app.inject({ method: "GET", url: review.url })).statusCode,
      401,
    );
    const selfie = await app.inject({
      method: "GET",
      url: review.url,
      headers,
    });
    assert.equal(selfie.statusCode, 200, selfie.body);
    assert.deepEqual(selfie.rawPayload, image);
    const decision = crm + `/memberships/${admit.id}/photo-review`;
    await call("POST", decision, 409, {
      revision: review.revision + 1,
      decision: "reject",
    });
    assert.equal(
      (
        await call("POST", decision, 200, {
          revision: review.revision,
          decision: "reject",
        })
      ).person.status,
      "pending_photo",
    );
    await call("GET", review.url, 404);
    assert(images.has("/test-selfies/synthetic-review"));
    await migration.query(
      `UPDATE app.presence_people SET active=true,admission_status='access_active',
       facial_id='synthetic-enrolled-face',door_confirmed_at=now()
       WHERE tenant_id=$1 AND id=$2`,
      [tenantId, admit.id],
    );
    await call("PATCH", crm + "/people/" + admit.id, 409, { facialId: null });
    await call("POST", crm + `/memberships/${admit.id}/expire`, 200, {});
    assert.deepEqual(
      (
        await migration.query(
          `SELECT change,status,facial_id FROM app.presence_door_access_jobs
           WHERE tenant_id=$1 AND person_id=$2`,
          [tenantId, admit.id],
        )
      ).rows,
      [
        {
          change: "removed",
          status: "pending",
          facial_id: "synthetic-enrolled-face",
        },
      ],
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
    const duplicate = await call(
      "POST",
      atlas + "/import-rows/" + detail.rows[1].rowId + "/match",
      409,
      { personId: person.id, overwrite: false },
    );
    assert.equal(duplicate.state, "duplicate");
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
    const nextImport = await call("POST", atlas + "/imports", 200, {
      fileName: "synthetic-overwrite.json",
      payload: JSON.stringify({
        m: { gamma: { notes: "New synthetic notes" } },
      }),
    });
    const nextDetail = await call(
      "GET",
      atlas + "/imports/" + nextImport.importId,
      200,
    );
    const matchUrl =
      atlas + "/import-rows/" + nextDetail.rows[0].rowId + "/match";
    const conflict = await call("POST", matchUrl, 409, {
      personId: person.id,
      overwrite: false,
    });
    assert.equal(conflict.state, "conflict");
    assert.equal(conflict.existing.notes, "Imported synthetic notes");
    await call("POST", matchUrl, 200, { personId: person.id, overwrite: true });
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
        "person_update",
        "photo_update",
        "photo_update",
        "photo_update",
        "visit_create",
        "visit_update",
        "visit_create",
        "visit_update",
        "person_delete",
        "visit_delete",
        "face_clock_retry",
        "face_clock_retry",
      ].map((action) => [action, ownerActor]),
    );
  } finally {
    await presence.close();
    storage.close();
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
      await c.query(
        `DELETE FROM app.presence_onboarding_replacement_invites r USING app.presence_onboarding_invites i
         WHERE (r.tenant_id,r.source_invite_id)=(i.tenant_id,i.id) AND i.tenant_id=$1 AND i.person_id=ANY($2::uuid[])`,
        [tenantId, personIds],
      );
      for (const table of [
        "presence_events",
        "presence_person_facial_ids",
        "presence_door_access_jobs",
        "presence_onboarding_invites",
        "presence_registered_guests",
        "presence_person_photos",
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
          `DELETE FROM app.${table} WHERE tenant_id=$1 AND ${table === "banco_people" ? "slug" : "person_slug"}=ANY($2::text[])`,
          [tenantId, [slug, retrySlug]],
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
