import test from "node:test";
import assert from "node:assert/strict";
import { identityPaths } from "../scripts/identity/ingress.ts";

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
