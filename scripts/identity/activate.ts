import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { identityOrigin } from "./public-request.ts";
import { verifySignInBrowser } from "../production/deploy.ts";
import {
  auditRuntimeActors,
  previousIdentityOrigin,
} from "../production/issuer.ts";
import { keycloakBindings } from "../../packages/keycloak/realm.ts";
import { enrollWorkforce } from "../production/enroll-workforce.ts";
import { openProductionVault } from "../production/vaultwarden.ts";
import {
  BootstrapError,
  credential,
  stage,
  useVaultwardenBindings,
  workstationDirectory,
} from "../production/workstation.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));

async function execute(script: string, ...args: string[]) {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "scripts/" + script + ".ts", ...args],
      { cwd: root, stdio: ["ignore", "inherit", "inherit"] },
    );
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else
        reject(
          new BootstrapError(
            "Activation stopped during " + script + " " + args.join(" ") + ".",
          ),
        );
    });
  });
}

async function enrollIdentity() {
  const values = keycloakBindings(identityOrigin);
  const vault = (await openProductionVault(true))!;
  useVaultwardenBindings((await vault.read()).values);
  await enrollWorkforce(
    {
      OIDC_ISSUER: values.OIDC_ISSUER,
      OIDC_AUDIENCE: values.OIDC_AUDIENCE,
      OIDC_CLIENT_ID: values.OIDC_CLIENT_ID,
      FV_APP_OIDC_CLIENT_ID: values.FV_APP_OIDC_CLIENT_ID,
      OIDC_MFA_ACR: values.OIDC_MFA_ACR,
      ACCESS_ADMIN_EMAILS: (await credential("ACCESS_ADMIN_EMAILS")) ?? "[]",
    },
    vault,
    keycloakBindings(previousIdentityOrigin).OIDC_ISSUER,
  );
  console.log("Verified and enrolled the Founder Village Keycloak bindings.");
}

async function main() {
  const [mode = "full", ...extra] = process.argv.slice(2);
  if (
    extra.length ||
    ![
      "full",
      "issuer",
      "preflight-issuer",
      "consumers",
      "verify-browser",
    ].includes(mode)
  )
    throw new BootstrapError(
      "Usage: npm run production:activate -- [issuer|preflight-issuer|consumers|verify-browser]",
    );
  process.chdir(root);
  const home = await workstationDirectory(root);
  const browser = () =>
    stage(
      "Direct public sign-in or deployed frontend browser verification failed.",
      () => verifySignInBrowser(home),
    );
  if (mode === "verify-browser") return browser();
  if (mode === "full")
    await execute("production-entry", "stage-runtime-parallel");
  await auditRuntimeActors(root, home);
  console.log("Verified the runtime issuer migration precondition.");
  if (mode === "preflight-issuer") return;
  if (mode !== "consumers") {
    await execute("identity/ingress", "prepare");
    await execute("identity/host", "apply");
    await execute("identity/operator", "verify");
  }
  await execute("identity/realm", "verify");
  await enrollIdentity();
  await execute("production-entry", mode === "full" ? "apply" : "apply-issuer");
  if (mode !== "consumers") {
    await execute("identity/ingress", "apply");
    await execute("identity/ingress", "verify");
    await browser();
  }
}

main().catch((error: unknown) => {
  console.error(
    error instanceof BootstrapError
      ? error.message
      : "Production activation failed a private input check.",
  );
  process.exitCode = 1;
});
