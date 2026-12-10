import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { SignJWT } from "jose";
import type pg from "pg";
import { api as runtimeApi } from "../services/api/app.ts";
import { communityId } from "../packages/frontend-contracts/founder-village-app/members.ts";
import { transaction } from "../packages/database/index.ts";

export async function exercisePresenceRoutes(api: pg.Pool, migration: pg.Pool) {
  const key = () => `synthetic-${randomUUID()}`;
  const face = randomUUID();
  const staffSlug = key();
  const config = {
    FV_ENV: "local",
    OIDC_ISSUER: "https://identity.example.test",
    OIDC_AUDIENCE: "synthetic-presence",
    LOCAL_JWT_SECRET: key(),
    PRESENCE_ORIGIN: "https://presence.example.test",
    PRESENCE_VISIT_TRUSTED_PROXY_IPS: "",
    HOUSE_API_KEY: key(),
    HA_TO_APP_TOKEN: key(),
    HA_TO_APP_HMAC_SECRET: key(),
    PRESENCE_FACE_CLOCK_STAFF: JSON.stringify({ [face]: staffSlug }),
    DOOR_SYNC_TOKEN: key(),
    DOOR_SYNC_HMAC_SECRET: key(),
    PRESENCE_STRIPE_WEBHOOK_SECRET: key(),
    PRESENCE_SESSION_SECRET: key(),
    STRIPE_PRICE_TIER_MAP: JSON.stringify({ price_fixture: "nomadic" }),
    RESEND_API_KEY: "",
    PRESENCE_ONBOARDING_EMAIL_FROM: "",
    PRESENCE_VISIT_EMAIL_FROM: "",
  };
  const prior = new Map(
    Object.keys(config).map((name) => [name, process.env[name]]),
  );
  Object.assign(process.env, config);
  const app = await runtimeApi({ "founder-village-app": api });
  const origin = {
    host: "presence.example.test",
    origin: config.PRESENCE_ORIGIN,
  };
  const house = { authorization: `Bearer ${config.HOUSE_API_KEY}` };
  const guestEmail = `${randomUUID()}@example.test`;
  const proxyIp = "192.0.2.1";
  const limitedClientIp = "198.51.100.1";
  const anotherClientIp = "198.51.100.2";
  const visitIpKey = (ip: string) =>
    createHmac("sha256", config.PRESENCE_SESSION_SECRET)
      .update(`visita:ip:${ip}`)
      .digest("hex");
  const personName = `Synthetic Presence ${randomUUID()}`;
  const stripeName = `Synthetic Stripe ${randomUUID()}`;
  const customer = `cus_${randomUUID().replaceAll("-", "")}`;
  const memberId = randomUUID();
  const actor = `${config.OIDC_ISSUER}|${memberId}`;
  const memberEmail = `${customer}@example.test`;
  const subscription = `sub_${randomUUID().replaceAll("-", "")}`;
  const replacementSubscription = `sub_${randomUUID().replaceAll("-", "")}`;
  const importedPersonId = randomUUID();
  const importedSubscription = `sub_${randomUUID().replaceAll("-", "")}`;
  const eventUid = randomUUID(),
    syncId = randomUUID(),
    currentSyncId = randomUUID(),
    staleRemovalSyncId = randomUUID(),
    wrongNonce = randomUUID();
  const invoiceId = `evt_${randomUUID().replaceAll("-", "")}`,
    importedReceiptId = `evt_${randomUUID().replaceAll("-", "")}`,
    importedUpdateId = `evt_${randomUUID().replaceAll("-", "")}`,
    staleUpdateId = `evt_${randomUUID().replaceAll("-", "")}`,
    shortenedUpdateId = `evt_${randomUUID().replaceAll("-", "")}`,
    laterCancellationId = `evt_${randomUUID().replaceAll("-", "")}`,
    earlierCancellationId = `evt_${randomUUID().replaceAll("-", "")}`,
    laterPaidId = `evt_${randomUUID().replaceAll("-", "")}`,
    lateOldPeriodId = `evt_${randomUUID().replaceAll("-", "")}`,
    resubscriptionId = `evt_${randomUUID().replaceAll("-", "")}`,
    staleInvoiceId = `evt_${randomUUID().replaceAll("-", "")}`,
    unfinishedDeletedId = `evt_${randomUUID().replaceAll("-", "")}`,
    unfinishedRenewedId = `evt_${randomUUID().replaceAll("-", "")}`,
    canceledAgainId = `evt_${randomUUID().replaceAll("-", "")}`,
    renewedDuringRevokeId = `evt_${randomUUID().replaceAll("-", "")}`,
    replacedSubscriptionDeletedId = `evt_${randomUUID().replaceAll("-", "")}`,
    replacementPaidId = `evt_${randomUUID().replaceAll("-", "")}`,
    deletedId = `evt_${randomUUID().replaceAll("-", "")}`;
  const hmac = (secret: string, value: string) =>
    createHmac("sha256", secret).update(value).digest("hex");
  const digest = (value: string) =>
    createHash("sha256").update(value).digest("hex");
  const invite = `${"A".repeat(20)}.${randomUUID().replaceAll("-", "")}`;
  const stripe = (payload: object) => {
    const raw = JSON.stringify(payload),
      stamp = Math.floor(Date.now() / 1000);
    return app.inject({
      method: "POST",
      url: "/api/presence/stripe/webhook",
      payload: raw,
      headers: {
        host: origin.host,
        "content-type": "application/json",
        "stripe-signature": `t=${stamp},v1=${hmac(config.PRESENCE_STRIPE_WEBHOOK_SECRET, `${stamp}.${raw}`)}`,
      },
    });
  };
  const nonces: string[] = [wrongNonce];
  const door = (url: string, payload?: string, nonce = randomUUID()) => {
    nonces.push(nonce);
    const method = payload === undefined ? "GET" : "POST",
      time = String(Math.floor(Date.now() / 1000));
    return app.inject({
      method,
      url,
      payload,
      headers: {
        host: origin.host,
        authorization: `Bearer ${config.DOOR_SYNC_TOKEN}`,
        "content-type": "application/json",
        "x-door-timestamp": time,
        "x-door-nonce": nonce,
        "x-door-signature": `sha256=${hmac(config.DOOR_SYNC_HMAC_SECRET, [time, nonce, method, url, digest(payload ?? "")].join("\n"))}`,
      },
    });
  };
  const expect = (
    response: { statusCode: number; body: string },
    status: number,
  ) => assert.equal(response.statusCode, status, response.body);
  let personId: string | undefined;
  try {
    expect(await app.inject({ url: "/api/presence/health" }), 200);
    expect(await app.inject({ url: "/api/presence" }), 401);
    expect(
      await app.inject({
        method: "POST",
        url: "/api/events",
        headers: house,
        payload: "not JSON",
      }),
      400,
    );
    const created = await app.inject({
      method: "POST",
      url: "/api/members",
      headers: house,
      payload: { nome: personName, id_facial: face, tipo: "staff" },
    });
    expect(created, 201);
    personId = created.json().member.id;
    const changed = await app.inject({
      method: "PUT",
      url: `/api/members/${face}`,
      headers: house,
      payload: { notas: "Fixture" },
    });
    expect(changed, 200);
    assert.equal(changed.json().member.notes, "Fixture");
    assert.equal(
      (await app.inject({ url: `/api/members/${face}`, headers: house })).json()
        .id,
      personId,
    );
    assert.equal(
      (
        await app.inject({
          url: "/api/members?kind=staff&active=true",
          headers: house,
        })
      )
        .json()
        .some((p: { id: string }) => p.id === personId),
      true,
    );
    expect(
      await app.inject({
        url: `/api/people/${personId}/photo`,
        headers: house,
      }),
      404,
    );
    const event = {
      facial_id: face,
      type: "entry",
      external_id: `house:${eventUid}`,
    };
    const entry = await app.inject({
      method: "POST",
      url: "/api/events",
      headers: house,
      payload: event,
    });
    expect(entry, 200);
    assert.equal(entry.json().inside, true);
    await transaction(api, async (c) => {
      await c.query(
        "SELECT set_config('fv.tenant',$1,true),set_config('fv.presence_route','house',true),set_config('fv.actor','',true)",
        [communityId],
      );
      assert.equal(
        (
          await c.query(
            "DELETE FROM app.presence_events WHERE tenant_id=$1 AND external_id=$2",
            [communityId, event.external_id],
          )
        ).rowCount,
        0,
      );
    });
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: "/api/events",
          headers: house,
          payload: event,
        })
      ).json().duplicate,
      true,
    );
    assert.equal(
      (await app.inject({ url: "/api/presence", headers: house }))
        .json()
        .inside.some((p: { id: string }) => p.id === personId),
      true,
    );
    assert.equal(
      (
        await app.inject({
          url: `/api/events?person_id=${personId}`,
          headers: house,
        })
      ).json().events.length,
      1,
    );
    assert.equal(
      (
        await app.inject({
          url: `/api/stats?person_id=${personId}`,
          headers: house,
        })
      ).json().totals.visits,
      1,
    );

    const haus = { authorization: `Bearer ${config.HA_TO_APP_TOKEN}` };
    expect(
      await app.inject({ url: "/api/haus/v1/health", headers: haus }),
      200,
    );
    const occurred = new Date(Date.now() - 3 * 3600 * 1000)
      .toISOString()
      .replace("Z", "-03:00");
    const access = JSON.stringify({
      event_uid: eventUid,
      occurred_at: occurred,
      source: "idface",
      decision: "granted",
      door_opened: true,
      person: { type: "member", person_id: face, name: personName },
      credential: "face",
      action: "entry",
      device_id: "fixture",
      raw: { secret: "not persisted" },
    });
    const postAccess = (signature: string) =>
      app.inject({
        method: "POST",
        url: "/api/haus/v1/access-events",
        payload: access,
        headers: {
          ...haus,
          "content-type": "application/json",
          "x-haus-signature": `sha256=${signature}`,
        },
      });
    expect(await postAccess("0".repeat(64)), 401);
    expect(await postAccess(hmac(config.HA_TO_APP_HMAC_SECRET, access)), 201);
    expect(await postAccess(hmac(config.HA_TO_APP_HMAC_SECRET, access)), 409);
    assert.equal(
      (
        await migration.query(
          "SELECT raw->'raw'->>'secret' AS secret FROM app.presence_haus_access_events WHERE tenant_id=$1 AND event_uid=$2",
          [communityId, eventUid],
        )
      ).rows[0].secret,
      "redacted",
    );
    assert.deepEqual(
      (
        await migration.query(
          "SELECT slug, status FROM app.presence_face_clock_ins WHERE tenant_id=$1 AND event_uid=$2",
          [communityId, eventUid],
        )
      ).rows,
      [{ slug: staffSlug, status: "pending" }],
    );

    const doorPath = "/api/haus/v1/door-sync";
    expect(await door(`${doorPath}/health`, undefined, wrongNonce), 200);
    expect(await door(`${doorPath}/health`, undefined, wrongNonce), 401);
    expect(await door(`${doorPath}/changes`), 200);
    await migration.query(
      `UPDATE app.presence_people SET door_revision=2,door_synced_revision=1,selfie_object_key='fixture'
       WHERE tenant_id=$1 AND id=$2`,
      [communityId, personId],
    );
    const doorRevision = async () =>
      (await door(`${doorPath}/changes`))
        .json()
        .members.find(
          (p: { presence_id: string }) => p.presence_id === personId,
        )?.revision;
    const fetchedRevision = await doorRevision();
    assert.equal(fetchedRevision, 2);
    await migration.query(
      "UPDATE app.presence_people SET door_revision=3 WHERE tenant_id=$1 AND id=$2",
      [communityId, personId],
    );
    const roster = {
      sync_id: syncId,
      enrolled: null,
      roster: [
        {
          presence_id: personId,
          door_user_id: face,
          email: null,
          revision: fetchedRevision,
        },
      ],
    };
    const reconciled = await door(doorPath, JSON.stringify(roster));
    expect(reconciled, 200);
    assert.equal(reconciled.json().unchanged, 1);
    assert.deepEqual(
      (await door(doorPath, JSON.stringify(roster))).json(),
      reconciled.json(),
    );
    expect(
      await door(doorPath, JSON.stringify({ ...roster, roster: [] })),
      409,
    );
    const currentRevision = await doorRevision();
    assert.equal(currentRevision, 3);
    expect(
      await door(
        doorPath,
        JSON.stringify({
          ...roster,
          sync_id: currentSyncId,
          roster: [{ ...roster.roster[0], revision: currentRevision }],
        }),
      ),
      200,
    );
    assert.equal(await doorRevision(), undefined);

    const visit = {
      intent: "register",
      email: guestEmail,
      returning: false,
      first_name: "Fixture",
      last_name: "Guest",
      reason: "day_pass",
    };
    const postVisit = (
      payload: object,
      headers: Record<string, string> = origin,
    ) => app.inject({ method: "POST", url: "/api/visita", headers, payload });
    expect(
      await postVisit(visit, {
        ...origin,
        origin: "https://unrelated.example.test",
      }),
      403,
    );
    const checked = await postVisit(visit);
    expect(checked, 200);
    assert.equal(checked.json().duplicate, false);
    assert.match(
      String(checked.headers["set-cookie"]),
      /HttpOnly; SameSite=Lax; Secure/,
    );
    assert.equal((await postVisit(visit)).json().duplicate, true);
    await migration.query(
      `UPDATE app.presence_events SET at=at-interval '1 day'
       WHERE tenant_id=$1 AND source='guest' AND person_id IN (
         SELECT id FROM app.presence_people WHERE tenant_id=$1 AND email=$2
       )`,
      [communityId, guestEmail],
    );
    const repeat = await postVisit({ ...visit, first_name: "Overwrite" });
    expect(repeat, 200);
    assert.equal(repeat.json().duplicate, false);
    assert.deepEqual(
      (
        await migration.query(
          "SELECT first_name FROM app.presence_registered_guests WHERE tenant_id=$1 AND email=$2",
          [communityId, guestEmail],
        )
      ).rows,
      [{ first_name: "Fixture" }],
    );
    assert.deepEqual(
      (await postVisit({ intent: "lookup", email: guestEmail })).json(),
      { ok: true, next: "reason" },
    );
    await migration.query(
      `INSERT INTO app.presence_rate_limits(id,tenant_id,scope,ip,at)
       SELECT gen_random_uuid(),$1,'visita_lookup',$2,now() FROM generate_series(1,60)`,
      [communityId, visitIpKey(limitedClientIp)],
    );
    const proxyVisit = (
      server: typeof app,
      remoteAddress: string,
      forwarded: string,
    ) =>
      server.inject({
        method: "POST",
        url: "/api/visita",
        remoteAddress,
        headers: { ...origin, "x-forwarded-for": forwarded },
        payload: { intent: "lookup", email: guestEmail },
      });
    expect(await proxyVisit(app, proxyIp, limitedClientIp), 200);
    process.env.PRESENCE_VISIT_TRUSTED_PROXY_IPS = proxyIp;
    const proxied = await runtimeApi({ "founder-village-app": api });
    try {
      expect(await proxyVisit(proxied, proxyIp, limitedClientIp), 429);
      expect(
        await proxyVisit(
          proxied,
          proxyIp,
          `${limitedClientIp}, ${anotherClientIp}`,
        ),
        200,
      );
      expect(await proxyVisit(proxied, anotherClientIp, limitedClientIp), 200);
    } finally {
      await proxied.close();
    }

    const paid = {
      id: invoiceId,
      created: 1760000300,
      type: "invoice.paid",
      data: {
        object: {
          customer,
          customer_email: memberEmail,
          customer_name: stripeName,
          subscription,
          lines: {
            data: [
              {
                price: { id: "price_fixture" },
                period: { start: 1760000000, end: 1762592000 },
              },
            ],
          },
        },
      },
    };
    expect(await stripe(paid), 200);
    assert.deepEqual((await stripe(paid)).json(), {
      ok: true,
      duplicate: true,
    });
    const pending = (
      await migration.query(
        "SELECT id,admission_status FROM app.presence_people WHERE tenant_id=$1 AND stripe_customer_id=$2",
        [communityId, customer],
      )
    ).rows[0];
    assert.equal(pending.admission_status, "pending_photo");
    const staleUpdate = {
      id: staleUpdateId,
      created: 1760000000,
      type: "customer.subscription.updated",
      data: {
        object: {
          object: "subscription",
          id: subscription,
          status: "active",
          current_period_start: 1757408000,
          current_period_end: 1760086400,
        },
      },
    };
    await transaction(migration, async (c) => {
      await c.query(
        `INSERT INTO app.presence_people
         (id,tenant_id,name,name_key,kind,active,admission_status,stripe_subscription_id,membership_starts_at,membership_ends_at)
         VALUES ($1,$2,'Synthetic imported member',$1::uuid::text,'member',false,'pending_photo',$3,to_timestamp(1760000000),to_timestamp(1762592000))`,
        [importedPersonId, communityId, importedSubscription],
      );
      await c.query(
        `INSERT INTO app.presence_admission_stripe_events
         (id,tenant_id,event_id,person_ref,received_at) VALUES ($1,$2,$3,$4,now())`,
        [randomUUID(), communityId, importedReceiptId, importedPersonId],
      );
    });
    expect(
      await stripe({
        ...staleUpdate,
        id: importedUpdateId,
        data: {
          object: { ...staleUpdate.data.object, id: importedSubscription },
        },
      }),
      200,
    );
    const membershipEnd = async (id = pending.id) =>
      (
        await migration.query(
          "SELECT membership_ends_at FROM app.presence_people WHERE tenant_id=$1 AND id=$2",
          [communityId, id],
        )
      ).rows[0].membership_ends_at.getTime();
    assert.equal(await membershipEnd(importedPersonId), 1762592000000);
    expect(await stripe(staleUpdate), 200);
    assert.deepEqual((await stripe(staleUpdate)).json(), {
      ok: true,
      duplicate: true,
    });
    assert.equal(await membershipEnd(), 1762592000000);
    expect(
      await stripe({
        ...staleUpdate,
        id: shortenedUpdateId,
        created: 1760000200,
        data: {
          object: {
            ...staleUpdate.data.object,
            current_period_start: 1760000000,
            current_period_end: 1762000000,
            cancel_at: 1762000000,
          },
        },
      }),
      200,
    );
    assert.equal(await membershipEnd(), 1762000000000);
    const cancellation = (id: string, created: number, end: number) => ({
      ...staleUpdate,
      id,
      created,
      data: {
        object: {
          ...staleUpdate.data.object,
          current_period_start: 1760000000,
          current_period_end: end,
          cancel_at: end,
        },
      },
    });
    expect(
      await stripe(cancellation(laterCancellationId, 1760000400, 1762200000)),
      200,
    );
    expect(
      await stripe(cancellation(earlierCancellationId, 1760000300, 1762100000)),
      200,
    );
    assert.equal(await membershipEnd(), 1762200000000);
    expect(
      await stripe({
        ...paid,
        id: laterPaidId,
        data: {
          object: {
            ...paid.data.object,
            lines: {
              data: [
                {
                  price: { id: "price_fixture" },
                  period: { start: 1762200000, end: 1764800000 },
                },
              ],
            },
          },
        },
      }),
      200,
    );
    expect(
      await stripe(cancellation(lateOldPeriodId, 1760000500, 1762400000)),
      200,
    );
    assert.equal(await membershipEnd(), 1764800000000);
    await migration.query(
      "UPDATE app.presence_onboarding_invites SET token_hash=$3,expires_at=now()+interval '1 day' WHERE tenant_id=$1 AND person_id=$2",
      [communityId, pending.id, digest(invite)],
    );
    const onboard = (action: string, input?: object, cookie?: string) =>
      app.inject({
        method: "POST",
        url: "/api/onboarding",
        headers: { ...origin, ...(cookie ? { cookie } : {}) },
        payload: { token: invite, action, input },
      });
    assert.deepEqual((await onboard("view")).json(), { state: "start" });
    const started = await onboard("start");
    expect(started, 200);
    const cookie = String(started.headers["set-cookie"]).split(";", 1)[0];
    assert.match(
      String(started.headers["set-cookie"]),
      /HttpOnly; Secure; SameSite=Strict/,
    );
    expect(await onboard("start"), 404);
    expect(
      await onboard(
        "advance",
        { step: "terms", agree: true, signedName: stripeName },
        cookie,
      ),
      409,
    );
    expect(
      await onboard(
        "advance",
        {
          step: "profile",
          fullName: stripeName,
          company: "Example",
          bio: "Test",
          phone: "+1 202 555 0149",
          linkedin: "https://www.linkedin.com/in/fixture-profile",
        },
        cookie,
      ),
      200,
    );
    assert.equal(
      (await onboard("view", undefined, cookie)).json().step,
      "terms",
    );
    expect(
      await onboard(
        "advance",
        { step: "terms", agree: true, signedName: stripeName },
        cookie,
      ),
      200,
    );
    expect(
      await onboard("advance", { step: "consent", agree: true }, cookie),
      200,
    );
    assert.equal(
      (await onboard("view", undefined, cookie)).json().step,
      "photo",
    );
    expect(
      await app.inject({
        method: "POST",
        url: "/api/onboarding/photo",
        headers: {
          ...origin,
          cookie,
          "content-type": "image/jpeg",
          "x-onboarding-token": invite,
        },
        payload: Buffer.from("invalid"),
      }),
      400,
    );
    const renewalStart = Math.floor(Date.now() / 1000) - 60;
    const renewalEnd = renewalStart + 2592000;
    const renewedInvoice = {
      ...paid,
      data: {
        object: {
          ...paid.data.object,
          lines: {
            data: [
              {
                price: { id: "price_fixture" },
                period: { start: renewalStart, end: renewalEnd },
              },
            ],
          },
        },
      },
    };
    const deletion = {
      type: "customer.subscription.deleted",
      data: { object: { object: "subscription", id: subscription } },
    };
    expect(
      await stripe({
        ...deletion,
        id: unfinishedDeletedId,
        created: renewalStart + 1,
      }),
      200,
    );
    expect(
      await stripe({
        ...renewedInvoice,
        id: unfinishedRenewedId,
        created: renewalStart + 2,
      }),
      200,
    );
    assert.equal(
      (await onboard("view", undefined, cookie)).json().step,
      "photo",
    );
    assert.deepEqual(
      (
        await migration.query(
          "SELECT admission_status,active FROM app.presence_people WHERE tenant_id=$1 AND id=$2",
          [communityId, pending.id],
        )
      ).rows,
      [{ admission_status: "pending_photo", active: false }],
    );
    await transaction(migration, async (c) => {
      await c.query(
        "INSERT INTO app.memberships(tenant_id,actor) VALUES ($1,$2)",
        [communityId, actor],
      );
      await c.query(
        "INSERT INTO app.members(id,tenant_id,actor,full_name,email) VALUES ($1,$2,$3,$4,$5)",
        [memberId, communityId, actor, stripeName, memberEmail],
      );
      await c.query(
        `INSERT INTO app.presence_person_emails(id,tenant_id,person_id,email,source)
         SELECT gen_random_uuid(),tenant_id,id,$3,'checkin' FROM app.presence_people WHERE tenant_id=$1 AND email=$2`,
        [communityId, guestEmail, memberEmail],
      );
      await c.query(
        "UPDATE app.presence_people SET onboarding_step='account',selfie_object_key='fixture' WHERE tenant_id=$1 AND id=$2",
        [communityId, pending.id],
      );
    });
    const token = await new SignJWT({
      email: memberEmail,
      email_verified: true,
    })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(memberId)
      .setIssuer(config.OIDC_ISSUER)
      .setAudience(config.OIDC_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(new TextEncoder().encode(config.LOCAL_JWT_SECRET));
    expect(
      await app.inject({
        method: "POST",
        url: "/api/onboarding",
        headers: { ...origin, cookie, authorization: `Bearer ${token}` },
        payload: {
          token: invite,
          action: "advance",
          input: { step: "account" },
        },
      }),
      200,
    );
    assert.deepEqual(
      (
        await migration.query(
          "SELECT member_id,onboarding_step FROM app.presence_people WHERE tenant_id=$1 AND id=$2",
          [communityId, pending.id],
        )
      ).rows,
      [{ member_id: memberId, onboarding_step: "done" }],
    );
    const memberFace = randomUUID();
    await migration.query(
      "UPDATE app.presence_people SET facial_id=$3,admission_status='access_active',active=true WHERE tenant_id=$1 AND id=$2",
      [communityId, pending.id, memberFace],
    );
    const deleted = {
      ...deletion,
      id: deletedId,
      created: renewalStart + 30,
    };
    expect(await stripe(deleted), 200);
    assert.deepEqual((await stripe(deleted)).json(), {
      ok: true,
      duplicate: true,
    });
    assert.equal(
      (
        await migration.query(
          "SELECT admission_status FROM app.presence_people WHERE tenant_id=$1 AND id=$2",
          [communityId, pending.id],
        )
      ).rows[0].admission_status,
      "access_expired",
    );
    assert.ok(
      (await door(`${doorPath}/changes`))
        .json()
        .members.some(
          (p: { presence_id: string; change: string; facial_id: string }) =>
            p.presence_id === pending.id &&
            p.change === "removed" &&
            p.facial_id === memberFace,
        ),
    );
    await migration.query(
      "UPDATE app.presence_luma_grants SET status='revoked',attempts=1 WHERE tenant_id=$1 AND person_id=$2",
      [communityId, pending.id],
    );
    const renewal = {
      ...renewedInvoice,
      id: resubscriptionId,
      created: deleted.created + 1,
    };
    const expiredEnd = await membershipEnd();
    expect(
      await stripe({
        ...renewal,
        id: staleInvoiceId,
        created: deleted.created - 1,
      }),
      200,
    );
    assert.equal(await membershipEnd(), expiredEnd);
    assert.equal(
      (
        await migration.query(
          "SELECT admission_status FROM app.presence_people WHERE tenant_id=$1 AND id=$2",
          [communityId, pending.id],
        )
      ).rows[0].admission_status,
      "access_expired",
    );
    expect(await stripe(renewal), 200);
    assert.equal(await membershipEnd(), renewalEnd * 1000);
    await migration.query(
      "UPDATE app.presence_people SET door_revision=4 WHERE tenant_id=$1 AND id=$2",
      [communityId, personId],
    );
    assert.equal(await doorRevision(), 4);
    const staleRemoval = JSON.stringify({
      ...roster,
      sync_id: staleRemovalSyncId,
      roster: [{ ...roster.roster[0], revision: 4 }],
      removed: [{ presence_id: pending.id, door_user_id: memberFace }],
    });
    const accepted = await door(doorPath, staleRemoval);
    expect(accepted, 200);
    assert.deepEqual(
      (await door(doorPath, staleRemoval)).json(),
      accepted.json(),
    );
    assert.equal(await doorRevision(), undefined);
    assert.deepEqual(
      (
        await migration.query(
          `SELECT p.active,p.admission_status,j.change,g.status AS luma_status
           FROM app.presence_people p
           JOIN app.presence_door_access_jobs j ON (j.tenant_id,j.person_id)=(p.tenant_id,p.id) AND j.status='pending'
           JOIN app.presence_luma_grants g ON (g.tenant_id,g.person_id)=(p.tenant_id,p.id)
           WHERE p.tenant_id=$1 AND p.id=$2`,
          [communityId, pending.id],
        )
      ).rows,
      [
        {
          active: true,
          admission_status: "access_active",
          change: "restored",
          luma_status: "pending",
        },
      ],
    );
    assert.equal(
      (await api.query("SELECT * FROM app.presence_onboarding_invites"))
        .rowCount,
      0,
    );
    await migration.query(
      "UPDATE app.presence_luma_revokes SET status='declined',attempts=1 WHERE tenant_id=$1 AND person_id=$2",
      [communityId, pending.id],
    );
    expect(
      await stripe({
        ...deleted,
        id: canceledAgainId,
        created: deleted.created + 2,
      }),
      200,
    );
    assert.deepEqual(
      (
        await migration.query(
          "SELECT status,attempts FROM app.presence_luma_revokes WHERE tenant_id=$1 AND person_id=$2",
          [communityId, pending.id],
        )
      ).rows,
      [{ status: "pending", attempts: 0 }],
    );
    await transaction(migration, async (c) => {
      await c.query(
        "UPDATE app.presence_luma_grants SET status='granted',attempts=1 WHERE tenant_id=$1 AND person_id=$2",
        [communityId, pending.id],
      );
      await c.query(
        "UPDATE app.presence_luma_revokes SET attempts=1,updated_at=now(),next_attempt_at=now()+interval '2 minutes' WHERE tenant_id=$1 AND person_id=$2",
        [communityId, pending.id],
      );
    });
    expect(
      await stripe({
        ...renewal,
        id: renewedDuringRevokeId,
        created: deleted.created + 3,
      }),
      200,
    );
    assert.deepEqual(
      (
        await migration.query(
          "SELECT status,attempts FROM app.presence_luma_grants WHERE tenant_id=$1 AND person_id=$2",
          [communityId, pending.id],
        )
      ).rows,
      [{ status: "pending", attempts: 0 }],
    );
    expect(
      await stripe({
        ...deleted,
        id: replacedSubscriptionDeletedId,
        created: deleted.created + 5,
      }),
      200,
    );
    expect(
      await stripe({
        ...renewal,
        id: replacementPaidId,
        created: deleted.created + 4,
        data: {
          object: {
            ...renewal.data.object,
            subscription: replacementSubscription,
          },
        },
      }),
      200,
    );
    assert.deepEqual(
      (
        await migration.query(
          "SELECT admission_status,active,stripe_subscription_id FROM app.presence_people WHERE tenant_id=$1 AND id=$2",
          [communityId, pending.id],
        )
      ).rows,
      [
        {
          admission_status: "access_active",
          active: true,
          stripe_subscription_id: replacementSubscription,
        },
      ],
    );
    await assert.rejects(
      api.query(
        "INSERT INTO app.presence_rate_limits (id,tenant_id,scope,ip,at) VALUES ($1,$2,'visita_lookup','test',now())",
        [randomUUID(), communityId],
      ),
      { code: "42501" },
    );
  } finally {
    await app.close();
    for (const [name, value] of prior) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await transaction(migration, async (c) => {
      const ids = (
        await c.query<{ id: string }>(
          "SELECT id FROM app.presence_people WHERE tenant_id=$1 AND (email=$2 OR stripe_customer_id=$3 OR id IN ($4,$5))",
          [communityId, guestEmail, customer, personId, importedPersonId],
        )
      ).rows.map(({ id }) => id);
      await c.query(
        "DELETE FROM app.presence_door_sync_nonces WHERE tenant_id=$1 AND nonce=ANY($2::text[])",
        [communityId, nonces],
      );
      await c.query(
        "DELETE FROM app.presence_door_sync_receipts WHERE tenant_id=$1 AND sync_id IN ($2,$3,$4)",
        [communityId, syncId, currentSyncId, staleRemovalSyncId],
      );
      await c.query(
        "DELETE FROM app.presence_haus_access_events WHERE tenant_id=$1 AND event_uid=$2",
        [communityId, eventUid],
      );
      await c.query(
        "DELETE FROM app.presence_admission_stripe_events WHERE tenant_id=$1 AND event_id=ANY($2::text[])",
        [
          communityId,
          [
            invoiceId,
            importedReceiptId,
            importedUpdateId,
            staleUpdateId,
            shortenedUpdateId,
            laterCancellationId,
            earlierCancellationId,
            laterPaidId,
            lateOldPeriodId,
            resubscriptionId,
            staleInvoiceId,
            unfinishedDeletedId,
            unfinishedRenewedId,
            canceledAgainId,
            renewedDuringRevokeId,
            replacedSubscriptionDeletedId,
            replacementPaidId,
            deletedId,
          ],
        ],
      );
      await c.query(
        "DELETE FROM app.presence_admission_audits WHERE tenant_id=$1 AND person_ref=ANY($2::text[])",
        [communityId, ids],
      );
      for (const table of [
        "presence_face_clock_ins",
        "presence_door_access_jobs",
        "presence_luma_grants",
        "presence_luma_revokes",
        "presence_onboarding_invites",
        "presence_registered_guests",
        "presence_person_emails",
        "presence_events",
      ]) {
        await c.query(
          `DELETE FROM app.${table} WHERE tenant_id=$1 AND person_id=ANY($2::uuid[])`,
          [communityId, ids],
        );
      }
      await c.query(
        "DELETE FROM app.presence_rate_limits WHERE tenant_id=$1 AND (email=$2 OR ip=$3)",
        [
          communityId,
          hmac(config.PRESENCE_SESSION_SECRET, `visita:email:${guestEmail}`),
          visitIpKey(limitedClientIp),
        ],
      );
      await c.query(
        "DELETE FROM app.presence_people WHERE tenant_id=$1 AND id=ANY($2::uuid[])",
        [communityId, ids],
      );
      await c.query("DELETE FROM app.members WHERE tenant_id=$1 AND id=$2", [
        communityId,
        memberId,
      ]);
      await c.query(
        "DELETE FROM app.memberships WHERE tenant_id=$1 AND actor=$2",
        [communityId, actor],
      );
    });
  }
}
