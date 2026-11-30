import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import {
  privateText,
  workstationDirectory,
} from "../production/workstation.ts";
import { identityHost, identitySsh } from "./ssh.ts";
import { realm } from "./realm.ts";
import { identityOrigin } from "./public-request.ts";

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
  applyTheme = false,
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
  const session = z
    .object({ access_token: z.string().regex(/^[A-Za-z0-9._-]+$/) })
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
  const get = async (path: string) =>
    JSON.parse(
      await identitySsh(
        host,
        curl + " -H @- '" + base + "/admin/realms/" + realm.realm + path + "'",
        "Authorization: Bearer " + session.access_token + "\n",
      ),
    ) as unknown;
  const realmSettings = z.object({
    realm: z.literal(realm.realm),
    enabled: z.literal(true),
    registrationAllowed: z.literal(false),
    bruteForceProtected: z.literal(true),
    webAuthnPolicyUserVerificationRequirement: z.literal("required"),
    browserFlow: z.literal(realm.browserFlow),
    loginTheme: z.string().nullish(),
  });
  let settings = realmSettings.parse(await get(""));
  if (applyTheme && settings.loginTheme !== realm.loginTheme) {
    // The Admin REST realm update accepts individual fields. Send only this
    // public setting and pass the management credential exclusively on stdin.
    await identitySsh(
      host,
      curl +
        " -H @- -H 'Content-Type: application/json' -X PUT --data '" +
        JSON.stringify({ loginTheme: realm.loginTheme }) +
        "' '" +
        base +
        "/admin/realms/" +
        realm.realm +
        "'",
      "Authorization: Bearer " + session.access_token + "\n",
    );
    settings = realmSettings.parse(await get(""));
  }
  if (settings.loginTheme !== realm.loginTheme)
    throw new Error("Login theme selection differs from the configured realm.");
  for (const client of realm.clients) {
    const [match] = z
      .tuple([z.object({ id: z.uuid() })])
      .parse(
        await get("/clients?clientId=" + encodeURIComponent(client.clientId)),
      );
    const record = z
      .object({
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
      })
      .parse(await get("/clients/" + match.id));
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
      const saved = record.protocolMappers.find(
        (entry) => entry.name === mapper.name,
      );
      if (
        saved?.protocolMapper !== mapper.protocolMapper ||
        Object.entries(mapper.config).some(
          ([key, value]) => saved.config[key] !== value,
        )
      )
        throw new Error("Client token mapper drift.");
    }
  }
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
          "Verified private Keycloak management access, login theme, realm and client registrations over pinned SSH.",
        ),
      () => {
        console.error(
          "Private Keycloak management access or realm configuration verification failed.",
        );
        process.exitCode = 1;
      },
    );
}
