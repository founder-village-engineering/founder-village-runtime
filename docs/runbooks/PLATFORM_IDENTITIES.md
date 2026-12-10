# Reconcile Convex identities against Keycloak

Run this on an isolated database first, with the R-06 import complete for the
target tenant in `founder-village-app` (see [Convex import](PLATFORM_CONVEX_IMPORT.md)).
This command does not call Keycloak or
the source system, provision accounts or memberships, or grant application
roles. Use `MIGRATION_FOUNDER_VILLAGE_APP_DATABASE_URL` (or its `_FILE`
variant) and the dedicated application migrator role. Set `OIDC_ISSUER` (or
`OIDC_ISSUER_FILE`) to exactly the target API's configured issuer; the command
uses it to translate Keycloak IDs to the runtime's `issuer|subject` actor keys.

1. Keep the inputs and report in an owner-only directory outside any Git
   checkout. Prepare both JSON files with mode `0600`; do not copy credentials,
   tokens, or other fields.
   - **Convex:** an object with `exportDigest` (SHA-256 of the exact export
     archived by R-06), `users` (every `users` document's `_id`, plus
     `email`, `emailVerificationTime`, `isAnonymous`, `status` and
     `deletedAt` when present), and `members` (every `founderVillageMembers`
     document's `_id` and `klausUserId`). Derive these fields directly from the
     archived export; do not substitute an email or infer verification. The
     command checks the recorded digest and ID coverage against the ledger;
     the operator must verify that the projection came from that archive.
     Retained users from older batches are not reconciled, but their existing
     actor links still prevent assigning the same actor to another user.
   - **Keycloak:** an object with `realm` set to `founder-village` and `users`
     containing `id`, `email` (when present), `emailVerified` (when present)
     and `enabled` from the realm's private Admin REST `GET /users` response.
     Use a current complete snapshot from the realm configured as the
     runtime's OIDC issuer: collect every page (`first`/`max`, no search or
     filter), confirm the distinct user count against `GET /users/count`, and
     keep account changes frozen across capture and application. Include
     disabled and unverified users so an ambiguous email cannot become an
     automatic match by omission.
2. Preview without writes, then review the private report:

   ```sh
   node --import tsx scripts/reconcile-platform-identities.ts plan \
     "$tenant_id" "$convex_json" "$keycloak_json" "$plan_report"
   ```

3. If the preview matches the reviewed inputs and tenant, rerun with `apply`
   and a different unused report path. Compare the totals and unresolved rows
   with the plan. The apply transaction links pending rows atomically and
   attaches a subject to the matching imported member through the R-06 ID
   mapping. It also attaches the actor to the imported profile if one exists
   and the verified actor does not already have a runtime profile. It does
   not overwrite the actor's existing profile or change directory consent.

The command matches only a single verified, active source user and a single
enabled, email-verified Keycloak account by trimmed, case-insensitive email.
It never uses a name or aliases; duplicates or occupied actors are conflicts.
An eligible account without an existing enabled tenant membership stays
pending. Approve and provision any eligible membership separately via the
existing operator authorization flow. Existing links, skipped rows and
conflicts are never overwritten; conflicts require manual review. Repeat
`plan` and `apply` with a new approved snapshot as accounts are verified.

Only aggregate totals go to stdout. The private report includes unresolved
source user IDs, states, and reasons, not emails or OIDC subjects. If an
attempt fails, use a fresh report path (it may already have created an empty
file); if the commit status is uncertain, run `plan` to inspect persisted
state before retrying.
