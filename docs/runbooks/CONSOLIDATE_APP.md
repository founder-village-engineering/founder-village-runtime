# Move Members and Food Deliveries into Founder Village

The former `founder-village-members` and `founders` databases supply the data for `founder-village-app`. Team uses its own `founder-village-team` namespace. A fresh installation uses `bin/fv up` to provision and migrate the new namespace. Follow these steps for a cluster that already has the legacy databases.

## Prepare the existing cluster

1. Verify the environment, signed source, and exact PostgreSQL container. Check the recovery point and preserve the last known compatible release and metadata. Review aggregate counts, old schema versions, old access grants, and pending payment work. [Recovery](RECOVERY.md)
2. Freeze writes to both legacy databases. Include both API colors, Hasura access, workers, scheduled jobs, and payment reconciliation. Coordinate Stripe webhook retries across the cutover. Settle published jobs and resolve enabled schedules before copying. Pending outbox rows can be copied and published after switching to the new queue. Preserve the Stripe metadata identifier in existing sessions and check any outstanding browser redirects to a retired hostname.
3. Render the target using its verified environment manifest. On an existing database service, run the generated `/run/fv/init.sql` against its PostgreSQL maintenance database. Apply `packages/database/migrate.ts` with that environment's generated file. This creates the destination schema using its own credentials. The destination starts with one migration-created tenant. On local upgrade, run these steps before `bin/fv up` inserts synthetic fixtures.

## Copy and verify the data

Run the rehearsal from the runtime checkout with the verified PostgreSQL container name in `postgres`. The transaction reads both legacy databases using the existing operator connection on the same server. It checks the source table inventory, keeps constraints active, and rolls back destination writes by default.

```sh
docker exec -i "$postgres" psql -X -U postgres -d founder-village-app -q \
  < database/maintenance/consolidate-founder-village-app.sql
```

Review the per-table counts. The import keeps the community tenant and every delivery tenant ID. Tenant IDs duplicated in the Members source receive separate deterministic UUIDs, with their memberships and dependent rows moved together. The import preserves checkout IDs, delivery-to-expense links, idempotency keys, and outbox history. The insert aborts if any destination constraint fails or the destination contains previous imports or other data. Resolve unexpected source tables, schema history, tenant collisions, or job states before continuing.

With writers still frozen, repeat against the same destination with `-v apply=on`. Compare persisted counts and relationships with the rehearsal. If the commit outcome is uncertain, inspect the destination before resuming. The copy leaves both source databases available for the recovery window.

If legacy storage objects exist, reconcile their exact keys from the old application prefixes to the new namespace and any remapped tenant IDs. Review administrator grants independently. Grant the new namespace only to identities approved for its combined scope. Reconcile old control operations and monitor entries with the retired namespaces.

## Presence admission data

Presence migration `009_presence_admission.sql` adds schema for admission, audits, onboarding, leads, and integration queues. The migrator owns imports. Migration `012_presence_routes.sql` enables scoped runtime reads and writes for Presence routes in the existing member-platform tenant. Other API transactions cannot see Stripe receipts, onboarding invite digests, door replay state, or rate-limit rows. Legacy credential hashes remain migrator-only and are not used for sign-in. Copy house photo objects to the private `OBJECT_BUCKET` and store their keys in `app.presence_person_photos`, not bytes or signed URLs.

Before cutover, configure the runtime API with the following Presence settings through the approved secret store:

| Routes | Settings |
| --- | --- |
| House (`/api/presence`, `/api/events`, `/api/stats`, `/api/members`, `/api/people/:id/photo`) | `HOUSE_API_KEY` for service clients. OIDC member-platform admins can use the other house endpoints, but event ingestion requires the house key. |
| HA (`/api/haus/v1/health`, `/api/haus/v1/access-events`) | `HA_TO_APP_TOKEN` and `HA_TO_APP_HMAC_SECRET`. Supply `PRESENCE_FACE_CLOCK_STAFF` as a private JSON object mapping facial IDs to staff slugs to queue face-clock entries. |
| Door sync (`/api/haus/v1/door-sync`) | `DOOR_SYNC_TOKEN` and `DOOR_SYNC_HMAC_SECRET`. Controllers must echo the applied `changes` revision as `revision` on the matching callback roster row. A roster without revisions can reconcile identities but does not acknowledge edits or restorations. |
| Stripe admission (`/api/presence/stripe/webhook`) | `PRESENCE_STRIPE_WEBHOOK_SECRET` (separate from member checkout) and `STRIPE_PRICE_TIER_MAP` (JSON object mapping Stripe price IDs to admission tiers). |
| Visit and onboarding (`/api/visita`, `/api/onboarding`, `/api/onboarding/photo`) | `PRESENCE_SESSION_SECRET` (at least 32 characters), `PRESENCE_ORIGIN` (exact HTTPS browser origin; defaults to `https://foundervillage.xyz`), optional `PRESENCE_ONBOARDING_ORIGIN` for issued onboarding links, and optional `WIFI_SSID`. Account completion needs a verified Keycloak email and a provisioned active member in the community tenant. |
| Email and storage | `RESEND_API_KEY` with `PRESENCE_VISIT_EMAIL_FROM` and/or `PRESENCE_ONBOARDING_EMAIL_FROM` to send those messages. For selfies, `PRESENCE_ONBOARDING_SELFIE_BUCKET` can select a separate private bucket; otherwise the private `OBJECT_BUCKET` is used. Reconcile imported selfie keys in the chosen bucket. |
| Worker maintenance and queues (`workers`) | Leave `PRESENCE_CRON_ENABLED` unset (or `false`) until cutover. Optional integration settings: `PRESENCE_LUMA_API_KEY`, `LUMA_TIER_NOMADIC`, `LUMA_TIER_RESIDENCE`, `LUMA_TIER_FELLOW`, `BANCO_FACE_KEY`, `AUTH_RESEND_KEY` (or `RESEND_API_KEY`), and `PRESENCE_MEMBERSHIP_EMAIL_FROM`. |

By default visit rate limits use the direct peer IP and ignore forwarded headers. Set `PRESENCE_VISIT_TRUSTED_PROXY_IPS` to a comma-separated list of the immediate ingress proxy's exact IP addresses (no CIDRs) only if that proxy overwrites `X-Forwarded-For` with the verified client IP or appends the verified client IP last. The visit endpoint uses only the rightmost value and only from a listed peer. Do not list addresses shared with untrusted callers.

The standard release renderer forwards the optional API bindings to both API colors and the optional worker bindings to `workers`, keeping `PRESENCE_CRON_ENABLED` disabled (`false`) by default until cutover. Deploy a release with this renderer before adding new Presence keys to the production catalog (Vaultwarden or `secrets/production.env`), because upgrades render with the serving release before promoting the candidate. Updating a Presence setting (such as setting `PRESENCE_CRON_ENABLED=false` for rollback) or removing a key from `secrets/production.env` updates the rendered overlay and recreates the affected services on the next promotion. Route only these API paths to the runtime; keep the `/onboarding/:token` page on the frontend with no-referrer and no-index headers. Preserve the original Host and signed request bytes at ingress. Traffic cutover is separate work. Keep the Convex and runtime writers from receiving the same live traffic.

## Promote and retire

- Release the compatible runtime and the two surviving frontend builds through the signed release and Pages procedures. Verify new Hasura source consistency, authorization for both product apps, authenticated Members and delivery persistence, Team access, and denial of the retired app IDs and origins. Reconcile both release colors, the admin pin, workers, and host service state. [Signed releases](DEPLOYMENT.md)
- Preserve the legacy data through the rollback window and control traffic to prevent writes from diverging. Once the new database accepts writes, returning to the old databases requires a reviewed data reconciliation or restore. Verify a backup of the new state before any authorized legacy database, role, queue, provider, or cache cleanup. [App retirement skill](../../.agents/skills/delete-founder-village-app/SKILL.md)
