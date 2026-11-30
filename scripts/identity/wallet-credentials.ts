import { generateKeyPairSync, randomBytes } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { exists, privateText, publish } from "../production/workstation.ts";

export async function walletCredentials(home: string, create: boolean) {
  const path = join(home, "keycloak", "wallet-credentials.json");
  if (create && !(await exists(path))) {
    const random = () => randomBytes(32).toString("hex");
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2_048 });
    await publish(
      path,
      JSON.stringify({
        clientSecret: random(),
        cookieKey: random(),
        signingKey: {
          ...privateKey.export({ format: "jwk" }),
          alg: "RS256",
          kid: random(),
        },
      }) + "\n",
    );
  }
  const random = z.string().regex(/^[a-f0-9]{64}$/);
  const jwk = z.string().regex(/^[a-zA-Z0-9_-]+$/);
  return z
    .object({
      clientSecret: random,
      cookieKey: random,
      signingKey: z.object({
        kty: z.literal("RSA"),
        alg: z.literal("RS256"),
        kid: random,
        n: jwk,
        e: jwk,
        d: jwk,
        p: jwk,
        q: jwk,
        dp: jwk,
        dq: jwk,
        qi: jwk,
      }),
    })
    .parse(JSON.parse(await privateText(path)));
}
