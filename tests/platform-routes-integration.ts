import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { SignJWT } from "jose";
import type pg from "pg";
import { secret, transaction } from "../packages/database/index.ts";
import { applicationId } from "../packages/frontend-contracts/founder-village-app/index.ts";
import { communityId } from "../packages/frontend-contracts/founder-village-app/members.ts";
import { frontends } from "../packages/frontends/index.ts";

export async function exercisePlatformRoutes(
  app: FastifyInstance,
  migration: pg.Pool,
  database: pg.Pool,
) {
  const stamp = randomUUID();
  const admin = randomUUID();
  const adminSubject = `admin-${stamp}`;
  const memberSubject = `member-${stamp}`;
  const visitorSubject = `visitor-${stamp}`;
  const adminActor = `${secret("OIDC_ISSUER")}|${adminSubject}`;
  const memberEmail = `${memberSubject}@example.test`;
  const visitorEmail = `${visitorSubject}@example.test`;
  const company = randomUUID();
  await transaction(migration, async (client) => {
    await client.query(
      `INSERT INTO app.members(id,tenant_id,actor,full_name,email) VALUES($1,$2,$3,'Fixture admin',$4)`,
      [admin, communityId, adminActor, `${adminSubject}@example.test`],
    );
    await client.query(
      "INSERT INTO app.memberships(tenant_id,actor) VALUES ($1,$2)",
      [communityId, adminActor],
    );
    await client.query(
      `INSERT INTO app.companies(id,tenant_id,founder_id,name,slug) VALUES($1,$2,$3,'Fixture platform','founder-village')
       ON CONFLICT (tenant_id,slug) DO NOTHING`,
      [company, communityId, admin],
    );
    await client.query(
      `INSERT INTO app.company_memberships(id,tenant_id,company_id,member_id,role,status)
       SELECT gen_random_uuid(),tenant_id,id,$2,'admin','active'
       FROM app.companies WHERE tenant_id=$1 AND slug='founder-village'`,
      [communityId, admin],
    );
  });
  const token = (subject: string, email: string, verified = true) =>
    new SignJWT({ email, email_verified: verified, name: "Fixture member" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(subject)
      .setIssuer(secret("OIDC_ISSUER"))
      .setAudience(secret("OIDC_AUDIENCE"))
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(new TextEncoder().encode(secret("LOCAL_JWT_SECRET")));
  const [adminToken, memberToken, visitorToken, unverified] = await Promise.all(
    [
      token(adminSubject, `${adminSubject}@example.test`),
      token(memberSubject, memberEmail),
      token(visitorSubject, visitorEmail),
      token(visitorSubject, visitorEmail, false),
    ],
  );
  const request = async (
    auth: string,
    path: string,
    status: number,
    payload?: object,
    method: "GET" | "POST" | "DELETE" = payload ? "POST" : "GET",
    tenant: string = communityId,
  ) => {
    const response = await app.inject({
      method,
      url: `/members/${path}`,
      payload,
      headers: {
        authorization: `Bearer ${auth}`,
        "x-application-id": applicationId,
        "x-tenant-id": tenant,
      },
    });
    assert.equal(
      response.statusCode,
      status,
      `${method} ${path}: ${response.body}`,
    );
    assert.equal(response.headers["cache-control"], "no-store");
    return response.json();
  };
  const now = Date.now();
  let kycStarts = 0;
  let providerStatus = "Not Started";
  let callback: unknown;
  const connectionsInUse: number[] = [];
  const originalFetch = globalThis.fetch;
  const kycKey = process.env.MEMBERS_DIDIT_API_KEY;
  const workflow = process.env.MEMBERS_DIDIT_WORKFLOW_ID;
  const sessionId = `synthetic-${stamp}`;
  process.env.MEMBERS_DIDIT_API_KEY = "synthetic-provider-fixture";
  process.env.MEMBERS_DIDIT_WORKFLOW_ID = "synthetic-workflow-fixture";
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== "https://verification.didit.me")
      return originalFetch(input, init);
    connectionsInUse.push(database.totalCount - database.idleCount);
    if (url.pathname === "/v3/session/") {
      ++kycStarts;
      callback = JSON.parse(String(init?.body)).callback;
      return Response.json({
        session_id: kycStarts === 1 ? sessionId : `${sessionId}-replacement`,
        status: "Not Started",
        url: "https://verify.didit.me/synthetic",
      });
    }
    assert.equal(url.pathname, `/v3/session/${sessionId}/decision/`);
    return Response.json({
      status: providerStatus,
      privateResult: "not returned",
    });
  };
  try {
    await request(adminToken, "access", 403, undefined, "GET", randomUUID());
    await request(memberToken, "admin/access", 403);
    await request(unverified, "access", 403, { email: visitorEmail });
    assert.equal((await request(visitorToken, "access", 200)).access, null);
    const pending = (await request(memberToken, "access", 200, {})).access;
    assert.equal(pending.status, "pending");
    assert.equal(
      (await request(memberToken, "access", 200, {})).access.memberId,
      pending.memberId,
    );
    await request(memberToken, "bounties?audience=member", 403);
    await request(memberToken, "admin/calendar", 403, {
      title: "Unauthorized",
    });
    const requests = (await request(adminToken, "admin/access?limit=100", 200))
      .requests;
    const record = requests.find(
      (row: { memberId: string }) => row.memberId === pending.memberId,
    );
    assert(record);
    const approval = {
      requestId: record.id,
      status: "approved",
      note: "Fixture approval",
      idempotencyKey: randomUUID(),
    };
    const initialDecision = await request(
      adminToken,
      "admin/decision",
      200,
      approval,
    );
    assert.equal(
      (await request(adminToken, "admin/decision", 200, approval)).auditId,
      initialDecision.auditId,
    );
    await request(adminToken, "admin/decision", 409, {
      ...approval,
      status: "rejected",
    });
    assert.equal(
      (await request(memberToken, "access", 200)).access.role,
      "member",
    );
    const balance = {
      memberId: pending.memberId,
      tokenBalanceUnits: "9007199254740993",
      reason: "Fixture adjustment",
      idempotencyKey: randomUUID(),
    };
    await request(memberToken, "admin/balance", 403, balance);
    const balanceAudit = await request(
      adminToken,
      "admin/balance",
      200,
      balance,
    );
    assert.equal(
      (await request(adminToken, "admin/balance", 200, balance)).auditId,
      balanceAudit.auditId,
    );
    assert.equal(
      (await request(memberToken, "balance", 200)).tokenBalanceUnits,
      balance.tokenBalanceUnits,
    );
    await request(adminToken, "admin/member-since", 400, {
      memberId: pending.memberId,
      memberSince: "2026-02-30",
      reason: "Fixture date",
      idempotencyKey: randomUUID(),
    });
    await request(adminToken, "admin/member-since", 200, {
      memberId: pending.memberId,
      memberSince: "2026-03-01",
      reason: "Fixture date",
      idempotencyKey: randomUUID(),
    });
    const invite = {
      email: visitorEmail,
      roles: ["visitor"],
      note: "Fixture invite",
      idempotencyKey: randomUUID(),
    };
    const invited = await request(adminToken, "admin/invites", 200, invite);
    assert.equal(
      (await request(adminToken, "admin/invites", 200, invite)).invite.id,
      invited.invite.id,
    );
    await request(unverified, "access", 403, {});
    const visitor = (await request(visitorToken, "access", 200, {})).access;
    assert.equal(visitor.status, "approved");
    assert.equal(visitor.role, "guest");
    assert(
      (await request(adminToken, "admin/invites", 200)).invites.some(
        (row: { id: string; status: string }) =>
          row.id === invited.invite.id && row.status === "claimed",
      ),
    );
    await request(visitorToken, "balance", 403);
    const event = await request(adminToken, "admin/calendar", 200, {
      title: "Fixture calendar",
      venue: "Fixture venue",
      start: now,
      end: now + 3600,
      url: "",
    });
    assert(
      (await request(visitorToken, "calendar", 200)).events.some(
        (row: { id: string }) => row.id === event.id,
      ),
    );
    const bounty = {
      key: randomUUID(),
      version: 0,
      title: "Fixture bounty",
      description: "Synthetic",
      audience: "member",
      status: "draft",
      actionUrl: "",
    };
    assert.equal(
      (await request(adminToken, "admin/bounties", 200, bounty)).bounty.version,
      1,
    );
    assert(
      !(
        await request(memberToken, "bounties?audience=member", 200)
      ).bounties.some((row: { key: string }) => row.key === bounty.key),
    );
    assert.equal(
      (
        await request(adminToken, "admin/bounties", 200, {
          ...bounty,
          version: 1,
          status: "published",
        })
      ).bounty.version,
      2,
    );
    await request(adminToken, "admin/bounties", 409, { ...bounty, version: 1 });
    assert(
      (
        await request(memberToken, "bounties?audience=member", 200)
      ).bounties.some((row: { key: string }) => row.key === bounty.key),
    );
    await request(visitorToken, "bounties?audience=member", 403);
    await request(
      adminToken,
      "admin/bounties",
      200,
      { key: bounty.key, version: 2 },
      "DELETE",
    );
    assert(
      !(
        await request(memberToken, "bounties?audience=member", 200)
      ).bounties.some((row: { key: string }) => row.key === bounty.key),
    );
    const importedKey = `legacyxx${stamp.slice(8)}`;
    await migration.query(
      `INSERT INTO app.member_bounties(id,tenant_id,key,title,description,audience,status,action_url,version)
       VALUES(gen_random_uuid(),$1,$2,'Imported bounty','Fixture','member','draft','',1)`,
      [communityId, importedKey],
    );
    const editedImport = await request(adminToken, "admin/bounties", 200, {
      ...bounty,
      key: importedKey,
      version: 1,
    });
    assert.equal(editedImport.bounty.key, importedKey);
    assert.equal(editedImport.bounty.version, 2);
    await request(
      adminToken,
      "admin/bounties",
      200,
      { key: importedKey, version: 2 },
      "DELETE",
    );
    await request(adminToken, "admin/metrics", 200);
    assert.equal((await request(memberToken, "kyc", 200)).status, "required");
    const started = await request(memberToken, "kyc", 200, {});
    assert.equal(started.status, "not_started");
    const frontend = frontends.find((entry) => entry.id === applicationId);
    assert(frontend);
    assert.equal(callback, `${frontend.productionOrigin}/kyc?returned=1`);
    providerStatus = "Approved";
    const resumed = await request(memberToken, "kyc", 200, {});
    assert.equal(
      kycStarts,
      1,
      "retry must not replace the original provider session",
    );
    assert.equal(resumed.url, started.url);
    assert.equal(
      (await request(memberToken, "kyc", 200)).status,
      "not_started",
    );
    const verified = await request(memberToken, "kyc", 200, {
      operation: "status",
    });
    assert.equal(verified.status, "verified");
    assert.equal(verified.privateResult, undefined);
    assert.equal(
      (await request(memberToken, "kyc", 200, {})).status,
      "verified",
    );
    assert.equal(kycStarts, 1);
    assert.deepEqual(
      connectionsInUse,
      [0, 0],
      "Didit calls must not hold an API database connection",
    );
    await request(adminToken, "admin/decision", 200, {
      ...approval,
      status: "revoked",
      idempotencyKey: randomUUID(),
    });
    assert.equal(
      (await request(adminToken, `admin/audit?requestId=${record.id}`, 200))
        .audit.length,
      2,
    );
    await request(memberToken, "calendar", 403);
  } finally {
    globalThis.fetch = originalFetch;
    if (kycKey === undefined) delete process.env.MEMBERS_DIDIT_API_KEY;
    else process.env.MEMBERS_DIDIT_API_KEY = kycKey;
    if (workflow === undefined) delete process.env.MEMBERS_DIDIT_WORKFLOW_ID;
    else process.env.MEMBERS_DIDIT_WORKFLOW_ID = workflow;
  }
}
