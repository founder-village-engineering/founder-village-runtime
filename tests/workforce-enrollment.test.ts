import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { enrollWorkforce } from "../scripts/production/enroll-workforce.ts";

test("workforce enrollment validates the complete registration before merging the six fields", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "fv-workforce-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const previous = process.env;
  process.env = { CREDENTIALS_DIRECTORY: directory };
  t.after(() => {
    process.env = previous;
  });
  const issuer = "https://identity.example.test/tenant";
  const input = {
    OIDC_ISSUER: issuer,
    OIDC_AUDIENCE: "test-api",
    OIDC_CLIENT_ID: "test-admin",
    FV_APP_OIDC_CLIENT_ID: "test-app",
    ACCESS_ADMIN_EMAILS: "admin@example.test, second@example.test",
    OIDC_MFA_ACR: "urn:example:strong",
  };
  const values = new Map<string, string>();
  const vault = {
    async read() {
      return { record: undefined, values };
    },
    async merge(incoming: ReadonlyMap<string, string>) {
      const added = [...incoming.keys()].filter(
        (key) => !values.has(key),
      ).length;
      for (const [key, value] of incoming) values.set(key, value);
      return { added, values };
    },
  };
  let supported = ["plain"];
  const discovery = t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(url, issuer + "/.well-known/openid-configuration");
    return Response.json({
      issuer,
      jwks_uri: issuer + "/keys",
      authorization_endpoint: issuer + "/authorize",
      token_endpoint: issuer + "/token",
      code_challenge_methods_supported: supported,
    });
  });
  for (const invalid of [
    { ...input, ACCESS_ADMIN_EMAILS: "private-invalid-value" },
    { ...input, OIDC_MFA_ACR: "multiple values" },
    { ...input, OIDC_ISSUER: undefined },
    { ...input, unexpected: "private-invalid-value" },
  ]) {
    await assert.rejects(
      enrollWorkforce(invalid, vault),
      /^Error: Supply exactly six workforce bindings/,
    );
  }
  process.env.OIDC_CLIENT_ID = "fixture-conflict";
  await assert.rejects(
    enrollWorkforce(input, vault),
    /differs for OIDC_CLIENT_ID\.$/,
  );
  delete process.env.OIDC_CLIENT_ID;
  assert.equal(discovery.mock.callCount(), 0);
  await assert.rejects(
    enrollWorkforce(input, vault),
    /^Error: Workforce issuer discovery or OIDC registration validation failed\.$/,
  );
  assert.equal(values.size, 0);
  supported = ["S256"];
  await enrollWorkforce(input, vault);
  await enrollWorkforce(input, vault);
  assert.deepEqual(Object.fromEntries(values), input);
  const previousIssuer = "https://old-identity.example.test/tenant";
  values.set("OIDC_ISSUER", previousIssuer);
  await assert.rejects(
    enrollWorkforce(input, vault),
    /differs for OIDC_ISSUER/,
  );
  await assert.rejects(
    enrollWorkforce(input, vault, issuer),
    /differs for OIDC_ISSUER/,
  );
  await enrollWorkforce(input, vault, previousIssuer);
  assert.deepEqual(Object.fromEntries(values), input);
  await assert.rejects(
    enrollWorkforce({ ...input, OIDC_AUDIENCE: "other" }, vault),
    /differs for OIDC_AUDIENCE\.$/,
  );
  assert.deepEqual(Object.fromEntries(values), input);
});
