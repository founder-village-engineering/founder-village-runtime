import { KEYCLOAK_REALM, MEMBER_FIRST_BROKER_FLOW } from "./realm.ts";

export const WALLET_PATH = "/wallet";
export const WALLET_BROKER_CLIENT = "fv-keycloak-solana";
export const MEMBER_PROVIDER_ALIASES = ["google", "solana"] as const;

export function brokerCallback(origin: string, alias: string) {
  return `${origin}/realms/${KEYCLOAK_REALM}/broker/${alias}/endpoint`;
}

type Provider = {
  alias: string;
  displayName: string;
  providerId: string;
  enabled: boolean;
  storeToken: boolean;
  trustEmail: boolean;
  linkOnly: boolean;
  hideOnLogin: boolean;
  firstBrokerLoginFlowAlias: string;
  config: Record<string, string>;
};

function memberProvider(
  provider: Pick<Provider, "alias" | "displayName" | "providerId" | "config">,
): Provider {
  return {
    ...provider,
    enabled: true,
    storeToken: false,
    trustEmail: false,
    linkOnly: false,
    hideOnLogin: false,
    firstBrokerLoginFlowAlias: MEMBER_FIRST_BROKER_FLOW,
    config: {
      syncMode: "IMPORT",
      showInAccountConsole: "ALWAYS",
      ...provider.config,
    },
  };
}

export function googleProvider(clientId: string, clientSecret: string) {
  return memberProvider({
    alias: "google",
    displayName: "Google",
    providerId: "google",
    config: {
      clientId,
      clientSecret,
      defaultScope: "openid profile email",
      guiOrder: "1",
      prompt: "select_account",
    },
  });
}

export function solanaProvider(origin: string, clientSecret: string) {
  const issuer = origin + WALLET_PATH;
  return memberProvider({
    alias: "solana",
    displayName: "Solana",
    providerId: "oidc",
    config: {
      clientId: WALLET_BROKER_CLIENT,
      clientSecret,
      issuer,
      authorizationUrl: issuer + "/auth",
      tokenUrl: issuer + "/token",
      jwksUrl: issuer + "/jwks",
      useJwksUrl: "true",
      validateSignature: "true",
      disableUserInfo: "true",
      clientAuthMethod: "client_secret_basic",
      pkceEnabled: "true",
      pkceMethod: "S256",
      defaultScope: "openid profile",
      prompt: "login",
      uiLocales: "true",
      guiOrder: "2",
    },
  });
}
