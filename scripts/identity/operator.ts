import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import {
  BootstrapError,
  credential,
  privateText,
  useVaultwardenBindings,
  workstationDirectory,
} from "../production/workstation.ts";
import { identityHost, identitySsh } from "./ssh.ts";
import { realm } from "./realm.ts";
import { identityOrigin } from "./public-request.ts";
import { configureMemberRegistration } from "./registration.ts";
import { openProductionVault } from "../production/vaultwarden.ts";
import {
  configureAccountScopes,
  configureFirstBrokerFlow,
  configureMemberProviders,
  configureMemberSessions,
  type RealmRequest,
} from "./member-identity.ts";
import {
  adminSessionLimits,
  KEYCLOAK_MEMBER_CLIENT,
  memberSessionLimits,
} from "../../packages/keycloak/realm.ts";
import { walletCredentials } from "./wallet-credentials.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const base = "http://127.0.0.1:18080";
const curl = `curl -q --fail --silent --max-time 20 --noproxy '*' -H 'Host: ${new URL(identityOrigin).host}' -H 'X-Forwarded-Proto: https' -H 'X-Forwarded-Port: 443'`;
const operator = z.object({
  adminUsername: z.string().min(1),
  adminPassword: z.string().min(1),
});

export async function verifyOperator(
  home: string,
  host: Awaited<ReturnType<typeof identityHost>>,
  apply = false,
) {
  const keys = operator.parse(
    JSON.parse(await privateText(join(home, "keycloak", "operator.json"))),
  );
  const form = new URLSearchParams({
    client_id: "admin-cli",
    grant_type: "password",
    username: keys.adminUsername,
    password: keys.adminPassword,
  });
  const authenticate = async () => {
    const started = Date.now();
    const login = z
      .object({
        access_token: z.string().regex(/^[A-Za-z0-9._-]+$/),
        expires_in: z.number().int().positive(),
      })
      .parse(
        JSON.parse(
          await identitySsh(
            host,
            curl +
              " --data-binary @- " +
              base +
              "/realms/master/protocol/openid-connect/token",
            form.toString(),
          ),
        ),
      );
    return {
      token: login.access_token,
      expiresAt: started + login.expires_in * 1000,
    };
  };
  let session = await authenticate();
  const request: RealmRequest = async (path, method = "GET", body) => {
    if (session.expiresAt - Date.now() < 15_000) session = await authenticate();
    const config = [
      "url = " + JSON.stringify(base + "/admin/realms/" + realm.realm + path),
      "request = " + method,
      'header = "Authorization: Bearer ' + session.token + '"',
    ];
    if (body)
      config.push(
        'header = "Content-Type: application/json"',
        "data-binary = " + JSON.stringify(JSON.stringify(body)),
      );
    const output = await identitySsh(
      host,
      curl + " --no-fail --write-out '\\n%{http_code}' --config -",
      config.join("\n") + "\n",
    );
    const status = /(?:^|\n)(\d{3})$/.exec(output);
    if (!status || !status[1]?.startsWith("2"))
      throw new BootstrapError(
        "Private Keycloak management " +
          method +
          " failed (HTTP " +
          (status?.[1] ?? "unknown") +
          ").",
      );
    const json = output.slice(0, status.index);
    return json ? (JSON.parse(json) as unknown) : undefined;
  };
  const realmSettings = z.object({
    realm: z.literal(realm.realm),
    enabled: z.literal(true),
    bruteForceProtected: z.literal(true),
    loginWithEmailAllowed: z.literal(true),
    duplicateEmailsAllowed: z.literal(false),
    webAuthnPolicyUserVerificationRequirement: z.literal("required"),
    browserFlow: z.literal(realm.browserFlow),
    loginTheme: z.string().nullish(),
  });
  let settings = realmSettings.parse(await request(""));
  if (apply && settings.loginTheme !== realm.loginTheme) {
    await request("", "PUT", { loginTheme: realm.loginTheme });
    settings = realmSettings.parse(await request(""));
  }
  if (settings.loginTheme !== realm.loginTheme)
    throw new Error("Login theme selection differs from the configured realm.");
  await configureMemberSessions(request, apply);
  for (const client of realm.clients) {
    const [match] = z
      .tuple([z.object({ id: z.uuid() })])
      .parse(
        await request(
          "/clients?clientId=" + encodeURIComponent(client.clientId),
        ),
      );
    const clientRecord = z.object({
      clientId: z.literal(client.clientId),
      enabled: z.literal(true),
      publicClient: z.literal(true),
      standardFlowEnabled: z.literal(true),
      implicitFlowEnabled: z.literal(false),
      directAccessGrantsEnabled: z.literal(false),
      serviceAccountsEnabled: z.literal(false),
      attributes: z.record(z.string(), z.string()),
      redirectUris: z.array(z.string()),
      webOrigins: z.array(z.string()),
      authenticationFlowBindingOverrides: z
        .record(z.string(), z.string())
        .optional(),
      protocolMappers: z.array(
        z.object({
          name: z.string(),
          protocolMapper: z.string(),
          config: z.record(z.string(), z.string()),
        }),
      ),
    });
    const path = "/clients/" + match.id;
    let record = clientRecord.parse(await request(path));
    if (apply) {
      const limits =
        client.clientId === KEYCLOAK_MEMBER_CLIENT
          ? memberSessionLimits
          : adminSessionLimits;
      if (
        Object.entries(limits).some(
          ([name, value]) => record.attributes[name] !== value,
        )
      ) {
        await request(path, "PUT", {
          attributes: { ...record.attributes, ...limits },
        });
        record = clientRecord.parse(await request(path));
      }
    }
    if (
      JSON.stringify([...client.redirectUris].sort()) !==
        JSON.stringify(record.redirectUris.sort()) ||
      JSON.stringify([...client.webOrigins].sort()) !==
        JSON.stringify(record.webOrigins.sort()) ||
      Object.entries(client.attributes).some(
        ([key, value]) => record.attributes[key] !== value,
      ) ||
      ("authenticationFlowBindingOverrides" in client &&
        client.authenticationFlowBindingOverrides?.browser !==
          record.authenticationFlowBindingOverrides?.browser)
    )
      throw new Error("Client registration drift.");
    for (const mapper of client.protocolMappers) {
      const find = () =>
        record.protocolMappers.find((entry) => entry.name === mapper.name);
      let saved = find();
      if (
        !saved &&
        apply &&
        "included.client.audience" in mapper.config &&
        mapper.config["included.client.audience"] === "account"
      ) {
        await request(path + "/protocol-mappers/models", "POST", mapper);
        record = clientRecord.parse(await request(path));
        saved = find();
      }
      if (
        saved?.protocolMapper !== mapper.protocolMapper ||
        Object.entries(mapper.config).some(
          ([key, value]) => saved.config[key] !== value,
        )
      )
        throw new Error("Client token mapper drift.");
    }
    if (client.clientId === KEYCLOAK_MEMBER_CLIENT)
      await configureAccountScopes(request, match.id, apply);
  }
  await configureMemberRegistration(request, apply);
  await configureFirstBrokerFlow(request, apply);
  const wallet = await walletCredentials(home, false);
  if (apply) {
    const vault = await openProductionVault();
    if (vault) useVaultwardenBindings((await vault.read()).values);
  }
  const [clientId, clientSecret] = await Promise.all([
    credential("FV_GOOGLE_CLIENT_ID"),
    credential("FV_GOOGLE_CLIENT_SECRET"),
  ]);
  if (
    Boolean(clientId) !== Boolean(clientSecret) ||
    (clientId &&
      !/^[a-zA-Z0-9-]+\.apps\.googleusercontent\.com$/.test(clientId)) ||
    (clientSecret && !/^[a-zA-Z0-9_-]{16,256}$/.test(clientSecret))
  )
    throw new Error("Google Web client credentials are incomplete or invalid.");
  const status = await configureMemberProviders(
    request,
    identityOrigin,
    wallet.clientSecret,
    clientId && clientSecret ? { clientId, clientSecret } : undefined,
    apply,
  );
  if (apply)
    console.log(
      status.google
        ? "Verified Google and Solana identity provider configuration."
        : "Verified Solana identity provider configuration. Google awaits its Web client credentials.",
    );
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  if (process.argv.length !== 3 || process.argv[2] !== "verify") {
    console.error("Usage: operator.ts verify");
    process.exitCode = 2;
  } else
    await (async () => {
      const home = await workstationDirectory(root);
      await verifyOperator(home, await identityHost(root, home));
    })().then(
      () =>
        console.log(
          "Verified private Keycloak management access, login theme, member registration and client settings over pinned SSH.",
        ),
      () => {
        console.error(
          "Private Keycloak management access or realm configuration verification failed.",
        );
        process.exitCode = 1;
      },
    );
}
