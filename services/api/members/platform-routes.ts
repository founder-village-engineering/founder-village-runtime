import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { denied, type Identity } from "../../../packages/auth/index.ts";
import { communityId } from "../../../packages/frontend-contracts/founder-village-app/members.ts";
import { registerMemberPlatformAdmin } from "./platform-admin.ts";
import { memberKyc } from "./platform-kyc.ts";
import {
  audience,
  bountyFields,
  platformAccess,
  type PlatformContext,
} from "./platform-store.ts";
import { memberContext } from "./store.ts";

export function registerMemberPlatformRoutes(
  app: FastifyInstance,
  db: pg.Pool,
  identityFor: (request: FastifyRequest) => Promise<Identity>,
) {
  const context: PlatformContext = async (request, run) => {
    const identity = await identityFor(request);
    return memberContext(db, identity.actor, (client) => run(client, identity));
  };

  app.get("/members/access", (req) =>
    context(req, async (client) => ({ access: await platformAccess(client) })),
  );

  app.post("/members/access", (req) =>
    context(req, async (client, { claims }) => {
      const email = z
        .email()
        .max(320)
        .safeParse(
          typeof claims.email === "string"
            ? claims.email.trim().toLowerCase()
            : null,
        );
      if (claims.email_verified !== true || !email.success) denied(403);
      const name =
        typeof claims.name === "string" && claims.name.trim()
          ? claims.name.trim().slice(0, 160)
          : email.data.slice(0, 160);
      const { rows } = await client.query<{ requested: boolean }>(
        "SELECT app.request_member_platform_access($1,$2,$3) AS requested",
        [communityId, email.data, name],
      );
      if (!rows[0]?.requested) denied(409);
      return { access: await platformAccess(client) };
    }),
  );

  app.get("/members/balance", (req) =>
    context(req, async (client) => {
      const access = await platformAccess(client);
      if (!access || access.role === "guest") denied(403);
      const { rows } = await client.query<{ tokenBalanceUnits: string }>(
        'SELECT token_balance_units::text AS "tokenBalanceUnits" FROM app.member_platform_details WHERE tenant_id=$1 AND member_id=$2',
        [communityId, access.memberId],
      );
      return rows[0] ?? { tokenBalanceUnits: "0" };
    }),
  );

  app.get("/members/calendar", (req) =>
    context(req, async (client) => {
      if (!(await platformAccess(client))?.allowed) denied(403);
      const { rows } = await client.query(
        `SELECT id,title,(extract(epoch FROM starts_at)*1000)::bigint::float8 AS start,
            (extract(epoch FROM ends_at)*1000)::bigint::float8 AS end,venue,url,'village' AS source
         FROM app.member_calendar WHERE tenant_id=$1 ORDER BY starts_at,id`,
        [communityId],
      );
      return { events: rows };
    }),
  );

  app.get("/members/bounties", (req) =>
    context(req, async (client) => {
      const query = z.object({ audience }).strict().parse(req.query);
      const access = await platformAccess(client);
      if (
        !access?.allowed ||
        (access.role === "guest" && query.audience === "member")
      )
        denied(403);
      const { rows } = await client.query(
        `SELECT ${bountyFields} FROM app.member_bounties
         WHERE tenant_id=$1 AND audience=$2 AND status='published' AND deleted_at IS NULL
         ORDER BY created_at DESC,id DESC`,
        [communityId, query.audience],
      );
      return { bounties: rows };
    }),
  );

  app.get("/members/kyc", async (req) =>
    memberKyc(db, (await identityFor(req)).actor, "read"),
  );
  app.post("/members/kyc", async (req) => {
    const { actor } = await identityFor(req);
    const { operation } = z
      .object({ operation: z.enum(["start", "status"]).default("start") })
      .strict()
      .parse(req.body ?? {});
    return memberKyc(db, actor, operation);
  });

  registerMemberPlatformAdmin(app, context);
}
