import type { FastifyRequest } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { bearer, denied } from "../../packages/auth/index.ts";
import { tenant } from "../../packages/database/index.ts";
import { applicationId } from "../../packages/frontend-contracts/founder-village-app/index.ts";
import { communityId } from "../../packages/frontend-contracts/founder-village-app/members.ts";

export const tenantId = communityId;
export const adminBase = "/api/admin/founder-village";
export const idParam = z.object({ id: z.uuid() });
export const pageParam = z.object({ cursor: z.uuid().optional() });
export const text = (max: number) => z.string().trim().max(max);
export const required = (max: number) => text(max).min(1);

export type AdminContext = { c: pg.PoolClient; actor: string; member: string };
export async function adminContext<T>(
  db: pg.Pool,
  req: FastifyRequest,
  run: (context: AdminContext) => Promise<T>,
): Promise<T> {
  const { actor } = await bearer(req);
  if (
    req.headers["x-application-id"] !== applicationId ||
    req.headers["x-tenant-id"] !== tenantId
  )
    denied(403);
  return tenant(db, actor, tenantId, async (c) => {
    const { rows } = await c.query<{ member: string | null; allowed: boolean }>(
      "SELECT app.is_member_platform_admin($1) AS allowed, app.current_member_id($1) AS member",
      [tenantId],
    );
    const access = rows[0];
    if (!access?.allowed || !access.member) denied(403);
    return run({ c, actor, member: access.member });
  });
}

export function found<T>(value: T | undefined): T {
  if (!value) denied(404);
  return value;
}

export function page<T extends { id: string }>(rows: T[], size = 20) {
  return {
    page: rows.slice(0, size),
    cursor: rows.length > size ? rows[size - 1]!.id : null,
  };
}
