import { pathToFileURL } from "node:url";
import { z } from "zod";
import { accessEmails } from "./access.ts";
import { oidcSettings } from "./discovery.ts";
import { openProductionVault } from "./vaultwarden.ts";
import { BootstrapError, projectedCredential, stage } from "./workstation.ts";

const singleLine = z
  .string()
  .min(1)
  .refine((value) => value === value.trim() && !/\p{Cc}/u.test(value));
const bindings = z.strictObject({
  OIDC_ISSUER: singleLine,
  OIDC_AUDIENCE: singleLine,
  OIDC_CLIENT_ID: singleLine,
  FV_APP_OIDC_CLIENT_ID: singleLine,
  OIDC_MFA_ACR: singleLine.refine((value) => !/\s/.test(value)),
  ACCESS_ADMIN_EMAILS: singleLine.refine((value) => {
    try {
      accessEmails(value, "admin");
      return true;
    } catch {
      return false;
    }
  }),
});

type Vault = NonNullable<Awaited<ReturnType<typeof openProductionVault>>>;

export async function enrollWorkforce(
  input: unknown,
  vault: Pick<Vault, "read" | "merge">,
  expectedIssuer?: string,
) {
  const parsed = bindings.safeParse(input);
  if (!parsed.success)
    throw new BootstrapError(
      "Supply exactly six workforce bindings with single-line values, a single MFA assurance value and a comma-separated administrator email list or [] for closed enrollment.",
    );
  const incoming = new Map(Object.entries(parsed.data));
  const { values } = await vault.read();
  for (const [name, value] of incoming) {
    const projected = await projectedCredential(name);
    if (
      (projected !== undefined && projected !== value) ||
      (values.has(name) &&
        values.get(name) !== value &&
        !(name === "OIDC_ISSUER" && values.get(name) === expectedIssuer))
    )
      throw new BootstrapError(
        "Existing workforce binding differs for " + name + ".",
      );
  }
  await stage(
    "Workforce issuer discovery or OIDC registration validation failed.",
    () => oidcSettings(parsed.data),
  );
  await vault.merge(incoming, expectedIssuer);
}

async function main() {
  if (process.argv.length !== 2 || process.stdin.isTTY)
    throw new BootstrapError(
      "Supply the workforce JSON object on private stdin.",
    );
  process.stdin.setEncoding("utf8");
  let input = "";
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > 256 * 1024)
      throw new BootstrapError("Workforce input exceeds the size limit.");
    input += chunk;
  }
  let object: unknown;
  try {
    object = JSON.parse(input);
  } catch {
    throw new BootstrapError("Workforce input must be a JSON object.");
  }
  const vault = (await openProductionVault(true))!;
  await enrollWorkforce(object, vault);
  console.log(
    "Verified issuer discovery and enrolled six workforce bindings in Vaultwarden.",
  );
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  await main().catch((error) => {
    console.error(
      error instanceof BootstrapError
        ? error.message
        : "Workforce enrollment failed a private input check.",
    );
    process.exitCode = 1;
  });
