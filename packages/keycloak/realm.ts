export const KEYCLOAK_REALM = "founder-village";
export const KEYCLOAK_ADMIN_CLIENT = "fv-admin";
export const KEYCLOAK_MEMBER_CLIENT = "fv-member";
export const KEYCLOAK_API_AUDIENCE = "fv-api";
export const KEYCLOAK_MFA_ACR = "urn:founder-village:acr:webauthn";
export const KEYCLOAK_NATIVE_CALLBACK =
  "com.foundervillage.app://auth/callback";

export interface KeycloakRealmOptions {
  adminOrigin: string;
  appOrigins: readonly string[];
  audience?: string;
  memberClientId?: string;
  adminClientId?: string;
  mfaAcr?: string;
}

function exactOrigin(value: string): string {
  const url = new URL(value);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (
    url.origin !== value ||
    url.hostname.includes("*") ||
    !(url.protocol === "https:" || (loopback && url.protocol === "http:"))
  )
    throw new Error(
      "Keycloak callbacks require exact HTTPS or loopback origins",
    );
  return value;
}

export function keycloakBindings(origin: string) {
  const issuer = exactOrigin(origin) + "/realms/" + KEYCLOAK_REALM;
  const protocol = issuer + "/protocol/openid-connect";
  return {
    OIDC_ISSUER: issuer,
    OIDC_JWKS_URL: protocol + "/certs",
    OIDC_AUTHORIZATION_ENDPOINT: protocol + "/auth",
    OIDC_TOKEN_ENDPOINT: protocol + "/token",
    OIDC_CLIENT_ID: KEYCLOAK_ADMIN_CLIENT,
    FV_APP_OIDC_CLIENT_ID: KEYCLOAK_MEMBER_CLIENT,
    OIDC_AUDIENCE: KEYCLOAK_API_AUDIENCE,
    OIDC_MFA_ACR: KEYCLOAK_MFA_ACR,
  };
}

type Requirement = "REQUIRED" | "ALTERNATIVE" | "CONDITIONAL";

function execution(
  authenticator: string,
  priority: number,
  requirement: Requirement = "REQUIRED",
  authenticatorConfig?: string,
) {
  return {
    authenticator,
    priority,
    requirement,
    authenticatorFlow: false,
    authenticatorConfig,
  };
}

function subflow(
  flowAlias: string,
  priority: number,
  requirement: Requirement,
  authenticator?: string,
) {
  return {
    flowAlias,
    priority,
    requirement,
    authenticatorFlow: true,
    authenticator,
  };
}

function flow(
  alias: string,
  authenticationExecutions: (
    ReturnType<typeof execution> | ReturnType<typeof subflow>
  )[],
  topLevel = false,
  id?: string,
  providerId = "basic-flow",
) {
  return {
    alias,
    id,
    providerId,
    builtIn: false,
    topLevel,
    authenticationExecutions,
  };
}

export function memberRegistration(memberClientId: string) {
  const registrationFlow = "FV member registration";
  const memberOnly = "FV member registration client";
  const form = "FV registration form";
  const clientCondition = {
    alias: "FV only the member client can register",
    config: { client_scope: memberClientId, negate: "false" },
  };
  return {
    settings: {
      registrationFlow,
      registrationAllowed: true,
      registrationEmailAsUsername: true,
      passwordPolicy: "length(12)",
    },
    clientCondition,
    flows: [
      // A false condition skips the sole registration subflow, leaving the request unsatisfied.
      flow(registrationFlow, [subflow(memberOnly, 10, "CONDITIONAL")], true),
      flow(memberOnly, [
        execution(
          "conditional-client-scope",
          10,
          "REQUIRED",
          clientCondition.alias,
        ),
        subflow(form, 20, "REQUIRED", "registration-page-form"),
      ]),
      flow(
        form,
        [
          execution("registration-user-creation", 10),
          execution("registration-password-action", 20),
        ],
        false,
        undefined,
        "form-flow",
      ),
    ],
  };
}

function publicClient(clientId: string, origins: string[]) {
  return {
    clientId,
    enabled: true,
    protocol: "openid-connect",
    publicClient: true,
    standardFlowEnabled: true,
    implicitFlowEnabled: false,
    directAccessGrantsEnabled: false,
    serviceAccountsEnabled: false,
    fullScopeAllowed: false,
    redirectUris: origins.map((origin) => origin + "/auth/callback"),
    webOrigins: origins,
    attributes: {
      "pkce.code.challenge.method": "S256",
      "oauth2.device.authorization.grant.enabled": "false",
    },
  };
}

export function keycloakRealm({
  adminOrigin,
  appOrigins,
  audience = KEYCLOAK_API_AUDIENCE,
  memberClientId = KEYCLOAK_MEMBER_CLIENT,
  adminClientId = KEYCLOAK_ADMIN_CLIENT,
  mfaAcr = KEYCLOAK_MFA_ACR,
}: KeycloakRealmOptions) {
  if (
    !appOrigins.length ||
    !mfaAcr.trim() ||
    [memberClientId, adminClientId, audience].some((id) => !id.trim()) ||
    new Set([memberClientId, adminClientId, audience]).size !== 3
  )
    throw new Error(
      "Keycloak requires member origins, assurance and three distinct identifiers",
    );
  const member = publicClient(memberClientId, [
    ...new Set(appOrigins.map(exactOrigin)),
  ]);
  const admin = publicClient(adminClientId, [exactOrigin(adminOrigin)]);
  const adminFlowId = "2046c9f5-eac7-46f4-9ad0-e63bee56dea0";
  const registration = memberRegistration(memberClientId);
  return {
    realm: KEYCLOAK_REALM,
    enabled: true,
    displayName: "Founder Village",
    loginTheme: "founder-village",
    sslRequired: "external",
    bruteForceProtected: true,
    ...registration.settings,
    resetPasswordAllowed: false,
    editUsernameAllowed: false,
    loginWithEmailAllowed: true,
    duplicateEmailsAllowed: false,
    internationalizationEnabled: true,
    supportedLocales: ["pt-BR", "en"],
    defaultLocale: "pt-BR",
    accessTokenLifespan: 300,
    defaultSignatureAlgorithm: "RS256",
    webAuthnPolicyRpEntityName: "Founder Village",
    webAuthnPolicyUserVerificationRequirement: "required",
    browserFlow: "FV member browser",
    authenticationFlows: [
      ...registration.flows,
      flow(
        "FV member browser",
        [
          execution("auth-cookie", 10, "ALTERNATIVE"),
          subflow("FV member credentials", 20, "ALTERNATIVE"),
        ],
        true,
      ),
      flow("FV member credentials", [
        execution("auth-username-password-form", 10),
        subflow("FV enrolled key", 20, "CONDITIONAL"),
      ]),
      flow("FV enrolled key", [
        execution("conditional-user-configured", 10),
        execution("webauthn-authenticator", 20),
      ]),
      flow(
        "FV administrator browser",
        [
          execution("auth-username-password-form", 10),
          subflow("FV administrator assurance", 20, "CONDITIONAL"),
        ],
        true,
        adminFlowId,
      ),
      flow("FV administrator assurance", [
        execution(
          "conditional-level-of-authentication",
          10,
          "REQUIRED",
          "FV fresh WebAuthn",
        ),
        subflow("FV existing key", 20, "REQUIRED"),
      ]),
      // One alternative inside a required flow prevents Keycloak from treating a missing key
      // as an invitation to register a new credential during privileged authentication.
      flow("FV existing key", [
        execution(
          "webauthn-authenticator",
          10,
          "ALTERNATIVE",
          "FV verified MFA",
        ),
      ]),
    ],
    authenticatorConfig: [
      registration.clientCondition,
      {
        alias: "FV fresh WebAuthn",
        config: { "loa-condition-level": "2", "loa-max-age": "0" },
      },
      {
        alias: "FV verified MFA",
        config: {
          "default.reference.value": "mfa",
          "default.reference.maxAge": "3600",
        },
      },
    ],
    clients: [
      {
        ...member,
        redirectUris: [...member.redirectUris, KEYCLOAK_NATIVE_CALLBACK],
        protocolMappers: [
          {
            name: "Founder Village API audience",
            protocol: "openid-connect",
            protocolMapper: "oidc-audience-mapper",
            config: {
              "included.custom.audience": audience,
              "id.token.claim": "false",
              "access.token.claim": "true",
            },
          },
        ],
      },
      {
        ...admin,
        authenticationFlowBindingOverrides: { browser: adminFlowId },
        attributes: {
          ...admin.attributes,
          "minimum.acr.value": mfaAcr,
          "acr.loa.map": JSON.stringify({ [mfaAcr]: 2 }),
        },
        protocolMappers: [
          {
            name: "Completed admin authentication methods",
            protocol: "openid-connect",
            protocolMapper: "oidc-amr-mapper",
            config: { "id.token.claim": "true", "access.token.claim": "false" },
          },
        ],
      },
    ],
  };
}
