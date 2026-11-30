import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import template from "../../config/production.example.json" with { type: "json" };
import {
  frontends,
  productionOrigins,
} from "../../packages/frontends/index.ts";
import {
  keycloakBindings,
  keycloakRealm,
} from "../../packages/keycloak/realm.ts";
import { boundedJson } from "../../packages/observability/http.ts";

export const identityOrigin = "https://id.foundervillage.org";
const primary = frontends.find(
  (frontend) => frontend.id === "founder-village-app",
);
if (!primary) throw new Error("Primary app registration missing.");
export const realm = keycloakRealm({
  adminOrigin: "https://" + template.admin_domain,
  appOrigins: productionOrigins(primary),
});

export async function verifyPublicRealm() {
  const expected = keycloakBindings(identityOrigin);
  const get = (url: string | URL) =>
    fetch(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(12_000),
    });
  const discovery = await get(
    expected.OIDC_ISSUER + "/.well-known/openid-configuration",
  );
  if (!discovery.ok) throw new Error("Discovery is unavailable.");
  z.object({
    issuer: z.literal(expected.OIDC_ISSUER),
    jwks_uri: z.literal(expected.OIDC_JWKS_URL),
    authorization_endpoint: z.literal(expected.OIDC_AUTHORIZATION_ENDPOINT),
    token_endpoint: z.literal(expected.OIDC_TOKEN_ENDPOINT),
    code_challenge_methods_supported: z
      .array(z.string())
      .refine((v) => v.includes("S256")),
    id_token_signing_alg_values_supported: z
      .array(z.string())
      .refine((v) => v.includes("RS256")),
  }).parse(await boundedJson(discovery));
  const jwks = await get(expected.OIDC_JWKS_URL);
  if (!jwks.ok) throw new Error("Realm keys are unavailable.");
  z.object({
    keys: z
      .array(
        z.object({
          kty: z.string(),
          alg: z.string().optional(),
          use: z.string().optional(),
          kid: z.string().min(1),
        }),
      )
      .refine((keys) =>
        keys.some(
          (key) =>
            key.use === "sig" && key.kty === "RSA" && key.alg === "RS256",
        ),
      ),
  }).parse(await boundedJson(jwks));
  for (const client of realm.clients) {
    for (const redirect of client.redirectUris) {
      const url = new URL(expected.OIDC_AUTHORIZATION_ENDPOINT);
      const state = randomBytes(32).toString("base64url");
      url.search = new URLSearchParams({
        client_id: client.clientId,
        response_type: "code",
        scope: "openid",
        redirect_uri: redirect,
        state,
        prompt: "none",
        code_challenge_method: "S256",
        code_challenge: randomBytes(32).toString("base64url"),
      }).toString();
      const result = await get(url);
      await result.body?.cancel();
      if (result.status !== 302 && result.status !== 303)
        throw new Error("Registered client or callback was rejected.");
      const callback = new URL(result.headers.get("location") ?? "");
      if (
        callback.searchParams.get("state") !== state ||
        callback.searchParams.get("error") !== "login_required" ||
        callback.searchParams.has("code")
      )
        throw new Error("Unexpected anonymous authorization result.");
      callback.search = "";
      if (callback.href !== redirect)
        throw new Error("Unexpected registered callback.");
    }
  }
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const [mode, ...extra] = process.argv.slice(2);
  if (extra.length || !["render", "verify"].includes(mode ?? "")) {
    console.error("Usage: realm.ts render|verify");
    process.exitCode = 2;
  } else if (mode === "render") {
    console.log(JSON.stringify(realm, null, 2));
  } else {
    await verifyPublicRealm().then(
      () =>
        console.log(
          "Verified production issuer, signing keys and both clients' registered callbacks.",
        ),
      () => {
        console.error(
          "Public identity provider discovery, signing keys or registered callback verification failed.",
        );
        process.exitCode = 1;
      },
    );
  }
}
