import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { keycloakBindings } from "../../packages/keycloak/realm.ts";
import { enrollWorkforce } from "../production/enroll-workforce.ts";
import { openProductionVault } from "../production/vaultwarden.ts";
import {
  BootstrapError,
  credential,
  exists,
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

async function main() {
  if (process.argv.length !== 2)
    throw new BootstrapError("Usage: npm run production:activate");
  process.chdir(root);
  const home = await workstationDirectory(root);
  if (!(await exists(join(home, "seal-intent.json")))) {
    await execute("production-entry", "stage-runtime");
  }
  await execute("identity/host", "apply");
  await execute("identity/operator", "verify");
  await execute("identity/ingress", "apply");
  await execute("identity/ingress", "verify");
  await execute("identity/realm", "verify");
  const values = keycloakBindings("https://id.foundervillage.org");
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
  );
  console.log("Verified and enrolled the Founder Village Keycloak bindings.");
  await execute("production-entry", "apply");
}

main().catch((error: unknown) => {
  console.error(
    error instanceof BootstrapError
      ? error.message
      : "Production activation failed a private input check.",
  );
  process.exitCode = 1;
});
