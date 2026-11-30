import { readFile } from "node:fs/promises";
import { z } from "zod";
import { createWalletServer } from "./server.ts";

const value = process.env;
const origin = z.url({ protocol: /^https$/ }).parse(value.IDENTITY_ORIGIN);
if (new URL(origin).origin !== origin)
  throw new Error("Wallet identity requires an exact HTTPS origin.");
const random = z.string().regex(/^[a-f0-9]{64}$/);
const keySchema = z.object({
  kty: z.literal("RSA"),
  alg: z.literal("RS256"),
  kid: z.string().min(16),
  n: z.string(),
  e: z.string(),
  d: z.string(),
  p: z.string(),
  q: z.string(),
  dp: z.string(),
  dq: z.string(),
  qi: z.string(),
});
function credentials() {
  try {
    return {
      signingKey: keySchema.parse(
        JSON.parse(value.FV_WALLET_SIGNING_JWK ?? "null"),
      ),
      clientSecret: random.parse(value.FV_WALLET_CLIENT_SECRET),
      cookieKey: random.parse(value.FV_WALLET_COOKIE_KEY),
    };
  } catch {
    throw new Error("Wallet identity credentials are missing or invalid.");
  }
}

const server = createWalletServer({
  origin,
  ...credentials(),
  browser: await readFile(new URL("./wallet.js", import.meta.url)),
});
server.listen(8080, "0.0.0.0");
process.once("SIGTERM", () => server.close());
