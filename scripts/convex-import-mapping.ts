export type Doc = Record<string, unknown> & {
  _id: string;
  _creationTime: number;
};
export type Row = Record<string, unknown>;
export type Ref = (table: string, value: unknown) => string | null;

export class ImportError extends Error {}

export const excluded = [
  "authSessions",
  "authAccounts",
  "authRefreshTokens",
  "authVerificationCodes",
  "authVerifiers",
  "authRateLimits",
  "otpRateLimits",
  "otpAuditEvents",
  "crossAppSsoHandoffs",
];

// Ordinary fields map from camelCase. Explicit suffixes distinguish epoch
// milliseconds (~), JSON (%), FK rewrites (@), and storage object keys (#).
export const mappings = [
  [
    "companies",
    "companies",
    "slug name founder_id=ownerUserId@users created_at~ updated_at~",
  ],
  [
    "memberships",
    "company_memberships",
    "company_id@companies member_id=userId@users role status created_at~ updated_at~",
  ],
  [
    "auditEvents",
    "member_audit_events",
    "company_id@companies actor_member_id=actorUserId@users kind entity_type entity_id metadata% created_at~",
  ],
  [
    "founderVillageAccess",
    "member_access",
    "member_id=userId@users email role status requested_at~ approved_at~ updated_at~",
  ],
  [
    "founderVillageAccessRequests",
    "member_access_requests",
    "member_id=klausUserId@users email display_name profile_image_url category status directory_card% requested_at~ reviewed_at~ reviewed_by@users review_note updated_at~",
  ],
  [
    "founderVillageCalendar",
    "member_calendar",
    "title starts_at=start~ ends_at=end~ venue url",
  ],
  ["founderVillageAnnouncements", "member_announcements", "title body week"],
  [
    "founderVillageInvites",
    "member_invites",
    "email roles status invited_by@users invite_note idempotency_key claimed_by@users claimed_at~ created_at~ updated_at~",
  ],
  [
    "founderVillageAdminGrants",
    "member_admin_grants",
    "email status granted_by@users claimed_by@users claimed_at~ created_at~ updated_at~",
  ],
  [
    "founderVillageBounties",
    "member_bounties",
    "key title description audience status action_url deleted_at~ version",
  ],
  [
    "founderVillageEntranceTablets",
    "entrance_tablets",
    "asset device_hash enrolled_by@users code expires_at~ last_code last_person@users welcome_until~",
  ],
  [
    "kioskSettings",
    "kiosk_settings",
    "asset=key whatsapp_url google_review_url luma_url wifi_ssid wifi_password",
  ],
  [
    "kioskSessions",
    "kiosk_sessions",
    "legacy_id=id status created_at=created_at expires_at=expires_at completed_at=completed_at platform_claim=platform_claim",
  ],
  [
    "founderVillageCheckIns",
    "member_check_ins",
    "day person asset recorded_by@users visitor%",
  ],
  [
    "founderVillageContactMessages",
    "member_contact_messages",
    "name email message created_at~",
  ],
  [
    "founderVillageApplications",
    "member_applications",
    "name email phone x_profile linkedin_profile instagram_profile github_handle working_on background why_joining membership_tier referral_code sms_opt_in marketing_opt_in status submission_count created_at~ updated_at~ internal_note internal_note_updated_at~ internal_note_updated_by@users",
  ],
  [
    "founderVillageKycChecks",
    "member_kyc_checks",
    "member_id=klausUserId@users provider status provider_session_id provider_workflow_id required_at~ started_at~ verified_at~ last_checked_at~ updated_at~",
  ],
  [
    "founderVillageAccessAudits",
    "member_access_audits",
    "request_id@founderVillageAccessRequests actor_member_id=actorKlausUserId@users previous_status next_status note idempotency_key created_at~",
  ],
  [
    "founderVillageBalanceAudits",
    "member_balance_audits",
    "member_id@founderVillageMembers actor_member_id=actorKlausUserId@users previous_token_balance_units next_token_balance_units reason idempotency_key created_at~",
  ],
  [
    "founderVillageMemberSinceAudits",
    "member_since_audits",
    "member_id@founderVillageMembers actor_member_id=actorKlausUserId@users previous_member_since next_member_since reason idempotency_key created_at~",
  ],
  [
    "presencePeople",
    "presence_people",
    "member_id=klausUserId@users source_uuid name name_key full_name external_id kind active email phone phone_e164 company notes linkedin_url bio facial_id photo_url photo_version welcome_sent_at~ admission_status payment_eligible tier stripe_customer_id stripe_subscription_id stripe_price_id stripe_event_id registration_origin consent_at~ consent_version terms_version terms_signed_at~ terms_signed_name onboarding_step selfie_object_key=selfieStorageId# selfie_uploaded_at~ photo_review_at~ photo_received_email_at~ door_confirmed_at~ door_device_id door_revision door_synced_revision membership_starts_at~ membership_ends_at~ membership_source created_at~ updated_at~",
  ],
  [
    "presencePersonEmails",
    "presence_person_emails",
    "email person_id@presencePeople source created_at~",
  ],
  [
    "presencePersonFacialIds",
    "presence_person_facial_ids",
    "facial_id person_id@presencePeople created_at~",
  ],
  [
    "presenceEvents",
    "presence_events",
    "source_event_id seq external_id person_id@presencePeople area type at~ source direction device meta% reason reason_detail host_person_id=hostMemberId@presencePeople host_member_name created_at~",
  ],
  [
    "presenceRegisteredGuests",
    "presence_registered_guests",
    "source_uuid person_id@presencePeople first_name last_name email whatsapp reason member_name other_text created_at~ updated_at~",
  ],
  [
    "presenceHausAccessEvents",
    "presence_haus_access_events",
    "source_id event_uid occurred_at~ source decision door_opened person_type person_ref facial_id person_name credential luma_event_id action device_id request_id test person_id@presencePeople presence_event_id@presenceEvents skip_reason raw% created_at~",
  ],
  [
    "presenceAdminAudits",
    "presence_admin_audits",
    "source_id at~ actor source_actor_user_id=actorKlausUserId action event_ref person_ref person_name fields outcome visits_deleted",
  ],
  [
    "presenceAdmissionAudits",
    "presence_admission_audits",
    "source_id at~ actor source_actor_user_id=actorKlausUserId action person_ref from_status to_status",
  ],
  [
    "presenceIdentityConflicts",
    "presence_identity_conflicts",
    "source_id at~ kind email_person_ref phone_person_ref kept_person_ref person_refs phone_e164",
  ],
  [
    "presenceAdmissionExceptions",
    "presence_admission_exceptions",
    "source_id person_id@presencePeople reason opened_at~ resolved_at~ owner stripe_event_id stripe_customer_id",
  ],
  [
    "presenceAdmissionStripeEvents",
    "presence_admission_stripe_events",
    "event_id person_ref price_id received_at~",
  ],
  [
    "presenceOnboardingInvites",
    "presence_onboarding_invites",
    "person_id@presencePeople token_hash expires_at~ created_at~ used_at~ email_due email_sent_at~ email_skipped send_lease_until~",
  ],
  [
    "presenceOnboardingReplacementInvites",
    "presence_onboarding_replacement_invites",
    "source_invite_id@presenceOnboardingInvites source_token_hash token_hash expires_at~ used_at~",
  ],
  [
    "presenceMembershipReminders",
    "presence_membership_reminders",
    "person_id@presencePeople kind term_ends_at~ sent_at~ lease_until~",
  ],
  [
    "presenceLumaGrants",
    "presence_luma_grants",
    "person_id@presencePeople tier status luma_membership_id http_status attempts updated_at~",
  ],
  [
    "presenceLumaRevokes",
    "presence_luma_revokes",
    "person_id@presencePeople status attempts http_status last_error next_attempt_at~ updated_at~",
  ],
  [
    "presenceLeads",
    "presence_leads",
    "source_uuid email name avatar_url tags luma_user_id luma_contact_id phone_e164 linkedin_url event_approved_count event_checked_in_count source person_id@presencePeople first_seen_at~ created_at~ updated_at~",
  ],
  ["presenceDoorSyncNonces", "presence_door_sync_nonces", "nonce seen_at~"],
  [
    "presenceDoorSyncReceipts",
    "presence_door_sync_receipts",
    "sync_id body_sha256 response% received_at~",
  ],
  [
    "presenceDoorSyncExceptions",
    "presence_door_sync_exceptions",
    "source_id reason door_user_id person_id@presencePeople sync_id seen_at~",
  ],
  [
    "presenceDoorAccessJobs",
    "presence_door_access_jobs",
    "person_id@presencePeople change status facial_id updated_at~",
  ],
  [
    "presenceFaceClockIns",
    "presence_face_clock_ins",
    "source_id event_uid person_id@presencePeople facial_id slug sp_day clock_hhmm status hub_status attempts last_error created_at~ updated_at~",
  ],
  [
    "presenceMemberCredentials",
    "presence_member_credentials",
    "person_id@presencePeople login_email password_hash created_at~ updated_at~",
  ],
  [
    "presencePersonPhotos",
    "presence_person_photos",
    "person_id@presencePeople object_key=storageId# mime updated_at~",
  ],
  [
    "presenceRateLimits",
    "presence_rate_limits",
    "scope source_id ip email ok at~",
  ],
  [
    "presenceAtlasRelationships",
    "presence_atlas_relationships",
    "person_id@presencePeople status met_date scheduled_at notes discovery answers nps next_steps imported_script_checks% source_atlas_id source_updated_at created_at~ updated_at~ updated_by@users",
  ],
  [
    "presenceAtlasIntros",
    "presence_atlas_intros",
    "person_a@presencePeople person_b@presencePeople title why made made_at~ source created_by@users created_at~ updated_at~",
  ],
  [
    "presenceAtlasImports",
    "presence_atlas_imports",
    "file_name exported_at status rows intros created_by@users created_at~ updated_at~",
  ],
  [
    "presenceAtlasImportRows",
    "presence_atlas_import_rows",
    "import_id@presenceAtlasImports atlas_id name_hint intro_only state record% person_id@presencePeople resolved_by@users resolved_at~",
  ],
  [
    "presenceAtlasImportIntros",
    "presence_atlas_import_intros",
    "import_id@presenceAtlasImports atlas_a atlas_b applied",
  ],
  [
    "presenceAtlasAudits",
    "presence_atlas_audits",
    "at~ actor_member_id=actorKlausUserId@users action person_id@presencePeople intro_id@presenceAtlasIntros import_id@presenceAtlasImports atlas_id fields",
  ],
  [
    "bancoPeople",
    "banco_people",
    "slug name daily_target_minutes start_date created_at~ updated_at~",
  ],
  [
    "bancoEntries",
    "banco_entries",
    "source_id person_slug entry_date entrada1 saida1 entrada2 saida2 obs pay_minutes created_at~ updated_at~",
  ],
  [
    "bancoAudits",
    "banco_audits",
    "person_slug action actor_type actor_member_id=actorKlausUserId@users entry_date summary before% after% at~",
  ],
  ["bancoAuthAttempts", "banco_auth_attempts", "scope key success at~"],
] as const;

export const sourceTables = [
  "users",
  "founderVillageMembers",
  "_storage",
  ...mappings.map(([source]) => source),
  ...excluded,
];

export function ms(value: unknown): Date {
  if (typeof value !== "number" || !Number.isFinite(new Date(value).valueOf()))
    throw new ImportError("Invalid source timestamp.");
  return new Date(value);
}

export function project(
  fields: string,
  doc: Doc,
  ref: Ref,
  objectKey: (value: unknown) => string | null,
): Row {
  return Object.fromEntries(
    fields.split(" ").map((spec) => {
      const [, column, alias, type, table] =
        /^([a-z0-9_]+)(?:=([\w]+))?([~%@#]?)(\w*)$/.exec(spec)!;
      const value =
        doc[
          alias ??
            column!.replace(/_([a-z0-9])/g, (_, letter: string) =>
              letter.toUpperCase(),
            )
        ];
      if (value == null) return [column, null];
      if (type === "~") return [column, ms(value)];
      if (type === "@") return [column, ref(table!, value)];
      if (type === "#") return [column, objectKey(value)];
      if (type === "%") return [column, JSON.stringify(value)];
      return [column, value];
    }),
  );
}
