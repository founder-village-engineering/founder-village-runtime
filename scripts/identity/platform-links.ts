import type pg from "pg";
import { z } from "zod";
import { oidcActor } from "../../packages/auth/index.ts";
import { transaction } from "../../packages/database/index.ts";
import { KEYCLOAK_REALM } from "../../packages/keycloak/realm.ts";

const sourceId = z.string().min(1).max(128);
export const convexIdentitySnapshot = z.object({
  exportDigest: z.string().regex(/^[a-f0-9]{64}$/),
  users: z.array(
    z.object({
      _id: sourceId,
      email: z.string().optional(),
      emailVerificationTime: z.number().positive().optional(),
      isAnonymous: z.boolean().optional(),
      status: z.enum(["active", "disabled"]).optional(),
      deletedAt: z.number().optional(),
    }),
  ),
  members: z.array(z.object({ _id: sourceId, klausUserId: sourceId })),
});
export const keycloakIdentitySnapshot = z.object({
  realm: z.literal(KEYCLOAK_REALM),
  users: z.array(
    z.object({
      id: z
        .string()
        .min(1)
        .max(512)
        .refine((id) => id === id.trim()),
      email: z.string().optional(),
      emailVerified: z.boolean().optional(),
      enabled: z.boolean(),
    }),
  ),
});

type ConvexSnapshot = z.infer<typeof convexIdentitySnapshot>;
type KeycloakSnapshot = z.infer<typeof keycloakIdentitySnapshot>;
type Mode = "plan" | "apply";
type State = "pending" | "conflict" | "linked" | "skipped";
type Link = { source_user_id: string; state: State; actor: string | null };
type Member = { id: string; actor: string | null };
type Decision =
  | { state: "pending" | "conflict" | "skipped"; reason: string }
  | { state: "linked"; actor: string; memberId?: string };

export class IdentityReconciliationError extends Error {}

const email = z.email();
function emailKey(value?: string) {
  const key = value?.trim().toLowerCase();
  return key && email.safeParse(key).success ? key : undefined;
}

function groupBy<T>(rows: readonly T[], keyOf: (row: T) => string | undefined) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    if (key === undefined) continue;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

function uniqueBy<T>(rows: readonly T[], keyOf: (row: T) => string) {
  const map = new Map(rows.map((row) => [keyOf(row), row]));
  if (map.size !== rows.length)
    throw new IdentityReconciliationError("A snapshot contains duplicate IDs.");
  return map;
}

export async function reconcilePlatformIdentities(
  db: pg.Pool,
  mode: Mode,
  tenant: string,
  source: ConvexSnapshot,
  realm: KeycloakSnapshot,
  issuer: string,
) {
  const sourceUsers = uniqueBy(source.users, (user) => user._id);
  uniqueBy(source.members, (member) => member._id);
  uniqueBy(realm.users, (user) => user.id);
  const membersByUser = groupBy(source.members, (member) => member.klausUserId);
  const sourceByEmail = groupBy(source.users, (user) => emailKey(user.email));
  const keycloakByEmail = groupBy(realm.users, (user) => emailKey(user.email));
  if (source.members.some((member) => !sourceUsers.has(member.klausUserId)))
    throw new IdentityReconciliationError(
      "A source member references a user outside the snapshot.",
    );

  return transaction(db, async (client) => {
    await client.query(
      mode === "apply"
        ? "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE"
        : "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
    );
    const batch = await client.query<{ id: string }>(
      `SELECT id FROM app.platform_import_batches
       WHERE tenant_id = $1 AND export_digest = $2`,
      [tenant, source.exportDigest],
    );
    if (batch.rows.length !== 1)
      throw new IdentityReconciliationError(
        "The export digest must match one import batch for this tenant.",
      );
    const { rows: links } = await client.query<Link & { batch_id: string }>(
      `SELECT source_user_id, state, actor, batch_id
       FROM app.platform_import_identities
       WHERE tenant_id = $1 ORDER BY source_user_id`,
      [tenant],
    );
    if (
      links.length !== sourceUsers.size ||
      links.some(
        (link) =>
          !sourceUsers.has(link.source_user_id) ||
          (link.state === "pending" && link.batch_id !== batch.rows[0]!.id),
      )
    )
      throw new IdentityReconciliationError(
        "Source users do not cover the tenant ledger or pending rows belong to a different batch.",
      );
    const { rows: mappedMembers } = await client.query<
      Member & { source_id: string; source_table: string }
    >(
      `SELECT i.source_id, i.source_table, m.id, m.actor
       FROM app.platform_import_ids i
       JOIN app.members m ON (m.tenant_id, m.id) = (i.tenant_id, i.target_id)
       WHERE i.tenant_id = $1 AND i.source_table IN ('founderVillageMembers', 'users')
         AND i.batch_id = $2`,
      [tenant, batch.rows[0]!.id],
    );
    const memberMap = new Map(
      mappedMembers
        .filter((row) => row.source_table === "founderVillageMembers")
        .map((row) => [row.source_id, row]),
    );
    const userMap = new Map(
      mappedMembers
        .filter((row) => row.source_table === "users")
        .map((row) => [row.source_id, row]),
    );
    if (
      memberMap.size !== source.members.length ||
      source.members.some((member) => !memberMap.has(member._id))
    )
      throw new IdentityReconciliationError(
        "Source members do not match the batch's imported member IDs.",
      );
    const { rows: memberships } = await client.query<{
      actor: string;
      enabled: boolean;
    }>("SELECT actor, enabled FROM app.memberships WHERE tenant_id = $1", [
      tenant,
    ]);
    const enabled = new Set(
      memberships.filter((row) => row.enabled).map((row) => row.actor),
    );
    const { rows: occupied } = await client.query<Member>(
      "SELECT id, actor FROM app.members WHERE tenant_id = $1 AND actor IS NOT NULL",
      [tenant],
    );
    const memberByActor = new Map(occupied.map((row) => [row.actor, row.id]));
    const claimed = new Set(links.map((link) => link.actor));
    const report = {
      mode,
      totals: {
        pending: 0,
        conflict: 0,
        linked: 0,
        skipped: 0,
        newlyLinked: 0,
      },
      unresolved: [] as {
        sourceUserId: string;
        state: "pending" | "conflict";
        reason: string;
      }[],
    };

    function decide(sourceUserId: string): Decision {
      const user = sourceUsers.get(sourceUserId)!;
      const key = emailKey(user.email);
      if (!key) return { state: "pending", reason: "missing_or_invalid_email" };
      const candidates = keycloakByEmail.get(key) ?? [];
      if (sourceByEmail.get(key)!.length > 1 || candidates.length > 1)
        return { state: "conflict", reason: "duplicate_email" };
      if (
        !user.emailVerificationTime ||
        user.isAnonymous ||
        user.status === "disabled" ||
        user.deletedAt !== undefined
      )
        return { state: "pending", reason: "source_not_verified_or_inactive" };
      const candidate = candidates[0];
      if (!candidate?.emailVerified || !candidate.enabled)
        return {
          state: "pending",
          reason: "no_enabled_verified_keycloak_match",
        };
      const sourceMembers = membersByUser.get(sourceUserId) ?? [];
      if (sourceMembers.length > 1)
        return { state: "conflict", reason: "multiple_source_members" };
      const member = sourceMembers[0]
        ? memberMap.get(sourceMembers[0]._id)!
        : userMap.get(sourceUserId);
      const actor = oidcActor(issuer, candidate.id);
      if (
        claimed.has(actor) ||
        (member?.actor && member.actor !== actor) ||
        (memberByActor.has(actor) && memberByActor.get(actor) !== member?.id)
      )
        return { state: "conflict", reason: "actor_already_assigned" };
      if (!enabled.has(actor))
        return { state: "pending", reason: "missing_enabled_membership" };
      return { state: "linked", actor, memberId: member?.id };
    }

    for (const link of links) {
      const result =
        link.state === "pending" ? decide(link.source_user_id) : undefined;
      const state = result?.state ?? link.state;
      report.totals[state]++;
      if (state === "pending" || state === "conflict")
        report.unresolved.push({
          sourceUserId: link.source_user_id,
          state,
          reason:
            result && result.state !== "linked"
              ? result.reason
              : "manual_review_required",
        });
      if (result?.state === "linked") {
        report.totals.newlyLinked++;
        if (mode === "apply") {
          if (result.memberId) {
            await client.query(
              `UPDATE app.members SET actor = $3, updated_at = now()
               WHERE tenant_id = $1 AND id = $2 AND actor IS NULL`,
              [tenant, result.memberId, result.actor],
            );
            await client.query(
              `UPDATE app.member_profiles AS imported SET actor = $3
               WHERE tenant_id = $1 AND id = $2 AND actor IS NULL
                 AND NOT EXISTS (
                   SELECT 1 FROM app.member_profiles WHERE tenant_id = $1 AND actor = $3
                 )`,
              [tenant, result.memberId, result.actor],
            );
          }
          await client.query(
            `UPDATE app.platform_import_identities
             SET state = 'linked', actor = $3, linked_at = now()
             WHERE tenant_id = $1 AND source_user_id = $2 AND state = 'pending'`,
            [tenant, link.source_user_id, result.actor],
          );
        }
      } else if (result?.state === "conflict" && mode === "apply") {
        await client.query(
          `UPDATE app.platform_import_identities SET state = 'conflict'
           WHERE tenant_id = $1 AND source_user_id = $2 AND state = 'pending'`,
          [tenant, link.source_user_id],
        );
      }
    }
    return report;
  });
}
