# Import the Platform Convex snapshot

Use a full **root Platform deployment** snapshot, not a single table export and not
a subset edited by hand. On a Linux operator host with Node.js and Info-ZIP
`unzip`, export with `npx convex export --include-file-storage` against the
approved source deployment. Keep the ZIP, unredacted Convex data, and any identity
projection in an owner-only directory outside any Git checkout. Set the ZIP mode
to `0600`; the importer reads it directly without extracting into the checkout.

Apply the runtime migrations to an isolated `founder-village-app` database first.
Use only its dedicated migrator connection in
`MIGRATION_FOUNDER_VILLAGE_APP_DATABASE_URL` (or its `_FILE` variant). The importer
targets the existing Platform community tenant; it does not select a tenant or
create users by matching names or email. Use one stable, lowercase Convex
deployment slug for both rehearsal and the final run.

```sh
node --import tsx scripts/import-platform-convex.ts dry-run "$deployment" "$archive"
node --import tsx scripts/import-platform-convex.ts apply "$deployment" "$archive"
node --import tsx scripts/import-platform-convex.ts reconcile "$deployment" "$archive"
```

- **Dry-run** validates data, references and destination constraints in a rolled
  back transaction and verifies the ZIP's storage bytes. It does not contact the
  bucket. The report describes the rollback rehearsal, not persisted writes.
- **Apply** uses `OBJECT_BUCKET`, `OBJECT_REGION`, `OBJECT_ENDPOINT`,
  `OBJECT_ACCESS_KEY`, and `OBJECT_SECRET_KEY` (or their `_FILE` variants) when the
  ZIP has files. Use an isolated private bucket for rehearsal. The importer
  verifies object length and SHA-256, uploads to deterministic content-addressed
  keys, and commits SQL only once required objects are confirmed. Object storage
  is not transactional: an interrupted apply can leave unreferenced objects.
  Re-running is safe; do not delete them without reviewing all references.
- **Reconcile** reads SQL and checks the expected keys in the bucket with HEAD.
  Its JSON includes the archive SHA-256 and counts of source documents, batch
  mappings, deliberate exclusions, retained mappings and expected/found
  projections per table. Counts check presence by tenant and mapped ID, not
  merely the size of the destination tables (and not a field-by-field checksum).
  A mismatch returns exit status 1. If a prior apply omitted or lost a row,
  resolve the report before cutover.

Replaying the same ZIP reuses its digest batch and stable ID mappings. A newer
archive updates rows that remain in the snapshot. Rows absent from the newer
archive are not deleted; retained counts require operator review. Unexpected
tables, missing required references, duplicate source IDs, and destination
natural-key collisions abort rather than silently accepting partial data or
guessing a merge. Historical text-only references are kept as text. Legacy
Supabase tracking fields and Convex authentication/session/OTP state are not
copied into product tables. Legacy Presence credential hashes remain
migrator-only; they are never used for runtime sign-in. An external legacy
photo URL or selfie key without a Convex storage ID remains a reference to
that original object; reconcile any such external storage separately.

Every source user starts pending, with an unlisted profile, and shares a
runtime member ID with their Platform member document if present. Manually
approve and run [R-07 identity reconciliation](PLATFORM_IDENTITIES.md) using
the same archive digest. The importer never resets an existing identity link.

Freeze Convex writers and repeat apply and reconciliation before switching
the frontend. Do not run the importer after runtime writers become active.
Keep Convex read-only and recoverable through the rollback window; follow
[the runtime consolidation safeguards](CONSOLIDATE_APP.md) for promotion.
