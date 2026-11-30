import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import template from "../../config/production.example.json" with { type: "json" };
import {
  frontends,
  productionOrigins,
} from "../../packages/frontends/index.ts";
import {
  KEYCLOAK_MEMBER_CLIENT,
  keycloakBindings,
  keycloakRealm,
} from "../../packages/keycloak/realm.ts";
import { boundedJson } from "../../packages/observability/http.ts";

import { identityOrigin, publicIdentityRequest } from "./public-request.ts";
const primary = frontends.find(
  (frontend) => frontend.id === "founder-village-app",
);
if (!primary) throw new Error("Primary app registration missing.");
export const realm = keycloakRealm({
  adminOrigin: "https://" + template.admin_domain,
  appOrigins: productionOrigins(primary),
});

async function verifyLoginForm(authorization: URL) {
  const url = new URL(authorization);
  url.searchParams.set("prompt", "login");
  const response = await publicIdentityRequest(url);
  if (
    !response.ok ||
    !response.headers.get("content-type")?.includes("text/html")
  )
    throw new Error("Interactive login is unavailable.");
  const html = await response.text();
  if (!html.includes('id="kc-form-login"'))
    throw new Error("Keycloak did not render the credential form.");
  const member = url.searchParams.get("client_id") === KEYCLOAK_MEMBER_CLIENT;
  if (html.includes('class="fv-auth-mode"') !== member)
    throw new Error("Unexpected sign-up navigation on the sign-in page.");
  if (
    html.includes('id="social-solana"') !== member ||
    (!member && html.includes('id="social-google"'))
  )
    throw new Error("Unexpected provider options on the sign-in page.");
  const stylesheet = "css/founder-village.css";
  const links = Array.from(
    html.matchAll(/<link\b[^>]*\bhref="([^"]+)"/gi),
    (match) => new URL(match[1]!, url),
  );
  const css = links.find(
    (link) =>
      link.origin === identityOrigin &&
      /^\/resources\/[\w-]+\/login\/founder-village\/[a-f0-9]{64}\//.test(
        link.pathname,
      ) &&
      link.pathname.endsWith("/" + stylesheet),
  );
  if (!css) throw new Error("The Founder Village login stylesheet is missing.");
  const expected = await readFile(
    new URL(
      "../../infra/keycloak/themes/founder-village/login/resources/" +
        stylesheet,
      import.meta.url,
    ),
  );
  const asset = await publicIdentityRequest(css);
  if (
    !asset.ok ||
    !asset.headers.get("content-type")?.includes("text/css") ||
    !expected.equals(await asset.bytes())
  )
    throw new Error("The public login stylesheet differs from the release.");

  url.searchParams.set("prompt", "create");
  const registration = await publicIdentityRequest(url);
  const hasForm = (await registration.text()).includes('id="kc-register-form"');
  if (
    member ? !registration.ok || !hasForm : registration.status < 400 || hasForm
  )
    throw new Error("Unexpected public registration response.");
}

export async function verifyPublicRealm() {
  const expected = keycloakBindings(identityOrigin);
  const discovery = await publicIdentityRequest(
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
  const jwks = await publicIdentityRequest(expected.OIDC_JWKS_URL);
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
      const result = await publicIdentityRequest(url);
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
      if (redirect === client.redirectUris[0]) await verifyLoginForm(url);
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
          "Verified production issuer, signing keys, callbacks, sign-in theme, member sign-up and administrator sign-up denial.",
        ),
      () => {
        console.error(
          "Public identity provider discovery, signing keys, callback or login theme verification failed.",
        );
        process.exitCode = 1;
      },
    );
  }
}
