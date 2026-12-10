import type { FastifyRequest } from "fastify";
import type pg from "pg";
import { z } from "zod";
import type { Identity } from "../../../packages/auth/index.ts";
import { communityId } from "../../../packages/frontend-contracts/founder-village-app/members.ts";

type Access = {
  memberId: string;
  email: string;
  displayName: string;
  role: "admin" | "member" | "guest";
  status: "approved" | "pending" | "rejected" | "revoked";
  allowed: boolean;
};

export type PlatformContext = <T>(
  request: FastifyRequest,
  run: (client: pg.PoolClient, identity: Identity) => Promise<T>,
) => Promise<T>;

export async function platformAccess(client: pg.PoolClient) {
  const { rows } = await client.query<{ access: Access | null }>(
    "SELECT app.member_platform_access($1) AS access",
    [communityId],
  );
  return rows[0]!.access;
}

export const text = (max: number) => z.string().trim().min(1).max(max);
export const httpsUrl = z
  .string()
  .trim()
  .max(2048)
  .refine((value) => {
    if (!value) return true;
    const url = URL.parse(value);
    return url?.protocol === "https:" && !url.username && !url.password;
  });
export const tokenBalance = z
  .string()
  .trim()
  .max(256)
  .regex(/^(0|[1-9][0-9]*)$/);
export const audience = z.enum(["guest", "member"]);
export const bountyFields =
  'key, title, description, audience, status, action_url AS "actionUrl", version';
