import test from "node:test";
import assert from "node:assert/strict";
import { identityPaths, identityRoutes } from "../scripts/identity/ingress.ts";

test("public identity routes admit only the Founder sign-in protocol and login assets", () => {
  const rules = identityPaths.map((path) => new RegExp(path));
  const allowed = (path: string) => rules.some((rule) => rule.test(path));
  for (const path of [
    "/realms/founder-village/.well-known/openid-configuration",
    "/realms/founder-village/protocol/openid-connect/token",
    "/realms/founder-village/login-actions/authenticate",
    "/resources/version/login/keycloak.v2/css/styles.css",
    "/resources/version/common/keycloak/vendor/patternfly-v5/patternfly.min.css",
  ])
    assert(allowed(path), path);
  for (const path of [
    "/admin/",
    "/realms/master/protocol/openid-connect/auth",
    "/realms/founder-village/clients-registrations/openid-connect",
    "/realms/founder-village/login-actions/../admin",
    "/resources/version/admin/keycloak.v2/css/styles.css",
    "/resources/version/login/../admin/secrets",
    "/resources/version/login/%2e%2e/admin/console",
    "/health/ready",
    "/metrics",
  ])
    assert(!allowed(path), path);
});

test("identity cutover keeps the old protocol during preparation and retires it to a sign-in bookmark", () => {
  const discovery = "/realms/founder-village/.well-known/openid-configuration";
  const service = (
    rules: ReturnType<typeof identityRoutes>,
    host: string,
    path: string,
  ) =>
    rules.find(
      (rule) =>
        !("hostname" in rule) ||
        (rule.hostname === host && new RegExp(rule.path!).test(path)),
    )?.service;
  const prepare = identityRoutes(true, true, false);
  const final = identityRoutes(true, false);
  const canonical = "auth.foundervillage.org";
  const legacy = "id.foundervillage.org";
  for (const host of [canonical, legacy]) {
    assert.equal(service(prepare, host, discovery), "http://127.0.0.1:18080");
    assert.equal(service(prepare, host, "/"), "http_status:404");
    assert.equal(service(final, host, "/"), "http://127.0.0.1:18081");
    assert.equal(service(final, host, "/admin/"), "http_status:404");
  }
  assert.equal(service(final, canonical, discovery), "http://127.0.0.1:18080");
  assert.equal(service(final, legacy, discovery), "http_status:404");
  for (const provider of ["google", "solana"]) {
    const broker = `/realms/founder-village/broker/${provider}`;
    assert.equal(
      service(final, canonical, broker + "/endpoint"),
      "http://127.0.0.1:18080",
    );
    assert.equal(
      service(final, canonical, broker + "/token"),
      "http_status:404",
    );
    assert.equal(
      service(prepare, legacy, broker + "/endpoint"),
      "http_status:404",
    );
  }
  const methods = "/realms/founder-village/account/linked-accounts";
  assert.equal(service(final, canonical, methods), "http://127.0.0.1:18080");
  assert.equal(
    service(final, canonical, methods + "/solana"),
    "http_status:404",
  );
  assert.equal(
    service(final, canonical, "/wallet/auth"),
    "http://127.0.0.1:18082",
  );
  assert.equal(
    service(final, canonical, "/wallet/session/end"),
    "http_status:404",
  );
  assert.equal(
    service(identityRoutes(false, false), legacy, "/"),
    "http_status:404",
  );
});
