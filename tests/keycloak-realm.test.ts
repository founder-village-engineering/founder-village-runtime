import assert from "node:assert/strict";
import test from "node:test";
import {
  KEYCLOAK_NATIVE_CALLBACK,
  keycloakRealm,
} from "../packages/keycloak/realm.ts";

const options = {
  adminOrigin: "https://admin.example.com",
  appOrigins: ["https://app.example.com", "https://members.example.com"],
};

test("Keycloak binds clients to distinct exact callbacks, S256 and the member API audience", () => {
  const realm = keycloakRealm({ ...options, audience: "fv-test-api" });
  const member = realm.clients.find(
    (client) => client.clientId === "fv-member",
  )!;
  const admin = realm.clients.find((client) => client.clientId === "fv-admin")!;
  assert.deepEqual(member.redirectUris, [
    "https://app.example.com/auth/callback",
    "https://members.example.com/auth/callback",
    KEYCLOAK_NATIVE_CALLBACK,
  ]);
  assert.deepEqual(admin.redirectUris, [
    "https://admin.example.com/auth/callback",
  ]);
  for (const client of realm.clients) {
    assert.equal(client.attributes["pkce.code.challenge.method"], "S256");
    assert.equal(client.publicClient, true);
    assert.equal(client.directAccessGrantsEnabled, false);
  }
  assert.deepEqual(member.protocolMappers[0]?.config, {
    "included.custom.audience": "fv-test-api",
    "access.token.claim": "true",
    "id.token.claim": "false",
  });
  assert.ok(
    admin.protocolMappers.every(
      (mapper) => mapper.protocolMapper !== "oidc-audience-mapper",
    ),
  );
  assert.equal(realm.registrationAllowed, true);
  assert.equal(realm.registrationEmailAsUsername, true);
  assert.equal(realm.loginTheme, "founder-village");
  assert.equal("users" in realm, false);
});

test("Keycloak rejects wildcard, insecure and path redirects and shared identifiers", () => {
  for (const invalid of [
    "https://*.example.com",
    "http://app.example.com",
    "https://example.com/path",
    "https://user@example.com",
  ]) {
    assert.throws(() => keycloakRealm({ ...options, appOrigins: [invalid] }));
  }
  assert.throws(() => keycloakRealm({ ...options, appOrigins: [] }));
  assert.throws(() => keycloakRealm({ ...options, audience: "fv-member" }));
});
