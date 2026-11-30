// Run with node --import tsx tests/keycloak-browser.ts. Uses synthetic identities in a
// disposable, loopback-only Keycloak server. Its embedded test DB is container-local.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "@playwright/test";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { adminAssurance } from "../packages/auth/index.ts";
import { buildLoginTheme } from "../scripts/identity/host-theme.ts";
import { configureMemberRegistration } from "../scripts/identity/registration.ts";
import {
  KEYCLOAK_REALM,
  KEYCLOAK_ADMIN_CLIENT,
  KEYCLOAK_MEMBER_CLIENT,
  KEYCLOAK_API_AUDIENCE,
  KEYCLOAK_MFA_ACR,
  keycloakRealm,
  memberRegistration,
} from "../packages/keycloak/realm.ts";

const token = () => randomBytes(32).toString("base64url");
let memberOrigin: string, adminOrigin: string;
const password = token();
const username = "key-proof";
const container = "fv-keycloak-browser-" + randomUUID();
const existingRealm = process.argv.includes("--existing-realm");
let stage = "provider startup";

function docker(...args: string[]) {
  return execFileSync("docker", args, {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    timeout: 180_000,
  }).trim();
}

function transaction(issuer: string, admin: boolean) {
  const client = admin ? KEYCLOAK_ADMIN_CLIENT : KEYCLOAK_MEMBER_CLIENT;
  const redirect = (admin ? adminOrigin : memberOrigin) + "/auth/callback";
  const state = token(),
    verifier = token(),
    nonce = token();
  const url = new URL(issuer + "/protocol/openid-connect/auth");
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: client,
    redirect_uri: redirect,
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    scope: admin ? "openid" : "openid profile email",
    state,
    nonce,
    ui_locales: "en",
    ...(admin
      ? { acr_values: KEYCLOAK_MFA_ACR, max_age: "0", prompt: "login" }
      : {}),
  }).toString();
  return { client, redirect, state, verifier, nonce, url };
}

async function enterPassword(page: Page, user: string) {
  const identifier = page.locator("#username");
  if (await identifier.isVisible()) await identifier.fill(user);
  await page.locator("#password").fill(password);
  await page.locator("#kc-login").click();
}

async function exchange(
  page: Page,
  issuer: string,
  txn: ReturnType<typeof transaction>,
) {
  await page.waitForURL((url) => url.origin + url.pathname === txn.redirect);
  const params = new URL(page.url()).searchParams;
  if (params.get("state") !== txn.state || !params.get("code"))
    throw new Error("OIDC callback rejected");
  const response = await fetch(issuer + "/protocol/openid-connect/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: txn.client,
      redirect_uri: txn.redirect,
      code: params.get("code")!,
      code_verifier: txn.verifier,
    }),
  });
  assert.ok(response.ok);
  return (await response.json()) as { id_token: string; access_token: string };
}

async function verifyBrowser(browser: Browser, issuer: string) {
  const page = await browser.newPage({ locale: "en" });
  page.setDefaultTimeout(12_000);

  page.on("dialog", (dialog) => dialog.accept("Synthetic test key"));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send(
    "WebAuthn.addVirtualAuthenticator",
    {
      options: {
        protocol: "ctap2",
        transport: "usb",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    },
  );
  const keys = createRemoteJWKSet(
    new URL(issuer + "/protocol/openid-connect/certs"),
  );

  stage = "password-only member authentication";
  const ordinary = transaction(issuer, false);
  await page.goto(ordinary.url.href);
  assert.ok(
    await page
      .locator(
        'link[rel="stylesheet"][href*="/login/founder-village/"][href$="/css/founder-village.css"]',
      )
      .count(),
  );
  assert.ok(
    await page.evaluate(() =>
      getComputedStyle(document.documentElement)
        .getPropertyValue("--fv-accent")
        .trim(),
    ),
  );
  await enterPassword(page, "password-only");
  const ordinaryTokens = await exchange(page, issuer, ordinary);
  await jwtVerify(ordinaryTokens.access_token, keys, {
    issuer,
    audience: KEYCLOAK_API_AUDIENCE,
    algorithms: ["RS256"],
  });

  stage = "password-only administrator denial";
  const weak = transaction(issuer, true);
  await page.goto(weak.url.href);
  assert.equal(await page.locator(".fv-auth-mode").count(), 0);
  await enterPassword(page, "password-only");
  // Existing credentials are required. Never treat a timeout or new-key enrollment as denial.
  await page.waitForFunction(
    () =>
      Boolean(
        document.querySelector(
          "#kc-error-message, #kc-feedback-wrapper .pf-m-danger",
        ),
      ) || new URL(location.href).searchParams.has("error"),
  );
  assert.equal(new URL(page.url()).searchParams.has("code"), false);
  assert.equal(await page.locator("#registerWebAuthn").count(), 0);

  await page.context().clearCookies();
  const member = transaction(issuer, false);
  stage = "member authorization";
  await page.goto(member.url.href);
  stage = "member password";
  await enterPassword(page, username);
  stage = "member key registration";
  await page.locator("#registerWebAuthn").click();
  stage = "member code exchange";
  const tokens = await exchange(page, issuer, member);
  stage = "member API audience and signature";
  const verification = await jwtVerify(tokens.access_token, keys, {
    issuer,
    audience: KEYCLOAK_API_AUDIENCE,
    algorithms: ["RS256"],
  });
  assert.equal(verification.payload.azp, KEYCLOAK_MEMBER_CLIENT);
  const enrolled = await cdp.send("WebAuthn.getCredentials", {
    authenticatorId,
  });
  assert.equal(enrolled.credentials.length, 1);
  let previousCount = enrolled.credentials[0]!.signCount;

  // Exercise a fresh authentication even with an already authenticated member or admin session.
  for (const attempt of [1, 2]) {
    stage = "administrator WebAuthn authentication " + attempt;
    const admin = transaction(issuer, true);
    await page.goto(admin.url.href);
    await enterPassword(page, username);
    await page.locator("#authenticateWebAuthnButton").click();
    const adminTokens = await exchange(page, issuer, admin);
    const { payload } = await jwtVerify(adminTokens.id_token, keys, {
      issuer,
      audience: KEYCLOAK_ADMIN_CLIENT,
      algorithms: ["RS256"],
    });
    if (
      payload.nonce !== admin.nonce ||
      payload.sub !== verification.payload.sub
    )
      throw new Error("token did not match the request and member subject");
    delete process.env.OIDC_MFA_ACR_FILE;
    process.env.OIDC_MFA_ACR = KEYCLOAK_MFA_ACR;
    adminAssurance(payload, KEYCLOAK_ADMIN_CLIENT);
    const { credentials } = await cdp.send("WebAuthn.getCredentials", {
      authenticatorId,
    });
    assert.ok(credentials[0]!.signCount > previousCount);
    previousCount = credentials[0]!.signCount;
  }
}

async function verifyRegistration(browser: Browser, issuer: string) {
  stage = "administrator registration denial";
  const admin = transaction(issuer, true);
  admin.url.searchParams.set("prompt", "create");
  const page = await browser.newPage({
    locale: "pt-BR",
    viewport: { width: 375, height: 812 },
  });
  page.setDefaultTimeout(12_000);
  const refused = await page.goto(admin.url.href);
  assert.ok(refused && refused.status() >= 400);
  assert.equal(await page.locator("#kc-register-form").count(), 0);

  stage = "open the member sign-in screen in Portuguese";
  const member = transaction(issuer, false);
  member.url.searchParams.set("ui_locales", "pt-BR");
  await page.goto(member.url.href);
  stage = "open registration from the Portuguese sign-in screen";
  await page.getByRole("link", { name: "Criar conta", exact: true }).click();
  await page.locator("#kc-register-form").waitFor();
  stage = "return to sign-in from registration";
  await page.getByRole("link", { name: "Entrar", exact: true }).click();
  await page.locator("#kc-form-login").waitFor();
  stage = "switch the member interface to English";
  const options = page.locator("#login-select-toggle option");
  const english = await options.evaluateAll((entries) =>
    entries.findIndex(
      (option) =>
        new URL(
          (option as HTMLOptionElement).value,
          location.origin,
        ).searchParams.get("kc_locale") === "en",
    ),
  );
  assert.notEqual(
    english,
    -1,
    "English must be available in the language selector",
  );
  await page.locator("#login-select-toggle").selectOption({ index: english });
  stage = "open registration from the English sign-in screen";
  await page.getByRole("link", { name: "Sign up", exact: true }).click();
  await page.getByRole("heading", { name: "Create your account" }).waitFor();
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );

  stage = "member registration and PKCE exchange";
  const email = "new-member@example.test";
  const form = page.locator("#kc-register-form");
  assert.equal(await form.locator("#username").count(), 0);
  await form.locator("#firstName").fill("New");
  await form.locator("#lastName").fill("Member");
  await form.locator("#email").fill(email);
  await form.locator("#password").fill(password);
  await form.locator("#password-confirm").fill(password);
  await form.getByRole("button", { name: "Create account" }).click();
  const created = await exchange(page, issuer, member);
  const keys = createRemoteJWKSet(
    new URL(issuer + "/protocol/openid-connect/certs"),
  );
  const { payload } = await jwtVerify(created.access_token, keys, {
    issuer,
    audience: KEYCLOAK_API_AUDIENCE,
    algorithms: ["RS256"],
  });
  assert.equal(payload.azp, KEYCLOAK_MEMBER_CLIENT);

  stage = "sign in with the new email address";
  await page.context().clearCookies();
  const returning = transaction(issuer, false);
  await page.goto(returning.url.href);
  await enterPassword(page, email);
  const signedIn = await exchange(page, issuer, returning);
  const verified = await jwtVerify(signedIn.access_token, keys, {
    issuer,
    audience: KEYCLOAK_API_AUDIENCE,
    algorithms: ["RS256"],
  });
  assert.equal(verified.payload.sub, payload.sub);
  await page.context().close();
}

async function migrateExistingRealm(issuer: string) {
  const base = new URL(issuer).origin;
  const response = await fetch(
    base + "/realms/master/protocol/openid-connect/token",
    {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "password",
        client_id: "admin-cli",
        username: "synthetic-operator",
        password,
      }),
    },
  );
  assert.ok(response.ok);
  const { access_token } = (await response.json()) as { access_token: string };
  await configureMemberRegistration(async (path, method, body) => {
    const result = await fetch(
      base + "/admin/realms/" + KEYCLOAK_REALM + path,
      {
        method,
        headers: {
          Authorization: "Bearer " + access_token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      },
    );
    assert.ok(
      result.ok,
      `Realm update rejected ${method ?? "GET"} ${path.split("/").length} (${result.status})`,
    );
    if (result.status === 200) return result.json() as Promise<unknown>;
  }, true);
}

async function main() {
  const dir = await mkdtemp(join(tmpdir(), "fv-keycloak-browser-"));
  const callback = createServer((req, res) => {
    res.writeHead(req.url?.startsWith("/auth/callback?") ? 200 : 404, {
      "Content-Type": "text/plain",
      "Cache-Control": "no-store",
    });
    res.end("Callback");
  });
  let browser: Browser | undefined,
    started = false;
  try {
    callback.listen(0, "127.0.0.1");
    await once(callback, "listening");
    const address = callback.address();
    assert.ok(address && typeof address === "object");
    memberOrigin = "http://127.0.0.1:" + address.port;
    adminOrigin = "http://localhost:" + address.port;
    const user = (name: string, enroll: boolean) => ({
      username: name,
      enabled: true,
      firstName: "Synthetic",
      lastName: "Test",
      email: name + "@example.test",
      emailVerified: true,
      requiredActions: enroll ? ["webauthn-register"] : [],
      credentials: [{ type: "password", value: password, temporary: false }],
    });
    const realm = {
      ...keycloakRealm({ adminOrigin, appOrigins: [memberOrigin] }),
      sslRequired: "none",
      users: [user(username, true), user("password-only", false)],
    };
    if (existingRealm) {
      const registration = memberRegistration(KEYCLOAK_MEMBER_CLIENT);
      realm.registrationAllowed = false;
      realm.registrationEmailAsUsername = false;
      realm.registrationFlow = "registration";
      realm.passwordPolicy = "";
      realm.authenticationFlows = realm.authenticationFlows.filter(
        ({ alias }) => !registration.flows.some((flow) => flow.alias === alias),
      );
      realm.authenticatorConfig = realm.authenticatorConfig.filter(
        ({ alias }) => alias !== registration.clientCondition.alias,
      );
    }
    const realmFile = join(dir, KEYCLOAK_REALM + "-realm.json");
    await writeFile(realmFile, JSON.stringify(realm), { mode: 0o644 });
    const themeDir = join(dir, "theme");
    await buildLoginTheme(
      fileURLToPath(new URL("../", import.meta.url)),
      themeDir,
    );
    const images = JSON.parse(
      await readFile(
        new URL("../config/images.lock.json", import.meta.url),
        "utf8",
      ),
    );
    const image =
      images.keycloak ??
      "quay.io/keycloak/keycloak:26.8.2@sha256:7e66a96e4739239070aeaf72e4c5decf0f7f682cfc725b9f7ea2b336eaba38b3";
    const compose = join(dir, "compose.json");
    await writeFile(
      compose,
      JSON.stringify({
        services: {
          "keycloak-browser": {
            image,
            command: ["start-dev", "--import-realm"],
            network_mode: "bridge",
            environment: {
              KC_HOSTNAME_STRICT: "false",
              ...(existingRealm
                ? {
                    KC_BOOTSTRAP_ADMIN_USERNAME: "synthetic-operator",
                    KC_BOOTSTRAP_ADMIN_PASSWORD: password,
                  }
                : {}),
            },
            volumes: [
              {
                type: "bind",
                source: themeDir,
                target: "/opt/keycloak/themes/founder-village",
                read_only: true,
              },
              {
                type: "bind",
                source: realmFile,
                target:
                  "/opt/keycloak/data/import/" + KEYCLOAK_REALM + "-realm.json",
                read_only: true,
              },
            ],
          },
        },
      }),
    );
    docker(
      "compose",
      "-p",
      "fv-local",
      "-f",
      compose,
      "run",
      "--detach",
      "--rm",
      "--no-deps",
      "--name",
      container,
      "--publish",
      "127.0.0.1::8080",
      "keycloak-browser",
    );
    started = true;
    const addr = docker("port", container, "8080/tcp");
    assert.match(addr, /^127\.0\.0\.1:\d+$/);
    // localhost is a secure WebAuthn relying party in Chromium.
    const issuer =
      "http://localhost:" + addr.split(":")[1] + "/realms/" + KEYCLOAK_REALM;
    const deadline = Date.now() + 120_000;
    while (true) {
      const ready = await fetch(issuer + "/.well-known/openid-configuration", {
        signal: AbortSignal.timeout(1500),
      }).catch(() => undefined);
      if (ready?.ok) break;
      if (
        Date.now() > deadline ||
        docker("inspect", "--format", "{{.State.Running}}", container) !==
          "true"
      )
        throw new Error("Keycloak did not become ready");
      await sleep(500);
    }
    if (existingRealm) {
      stage = "apply the member signup flow to an existing realm";
      await migrateExistingRealm(issuer);
      stage = "verify a repeated configuration run";
      await migrateExistingRealm(issuer);
    }
    browser = await chromium.launch();
    await verifyBrowser(browser, issuer);
    await verifyRegistration(browser, issuer);
    console.log(
      "Verified Keycloak registration, returning member sign-in, administrator registration and password-only denial, and two fresh WebAuthn admin sign-ins.",
    );
  } finally {
    callback.close();
    await browser?.close();
    if (started) docker("rm", "--force", container);
    await rm(dir, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  // Playwright and OAuth error objects can contain authorization codes and URLs.
  console.error(
    "Keycloak browser verification failed during " +
      stage +
      " (" +
      (error instanceof Error
        ? stage.includes("configuration") ||
          stage.startsWith("apply the member")
          ? error.message
          : error.name
        : "error") +
      ")",
  );
  process.exitCode = 1;
});
