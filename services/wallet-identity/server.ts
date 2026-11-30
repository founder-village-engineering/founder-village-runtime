import { createHmac } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { ed25519 } from "@noble/curves/ed25519.js";
import { createSignInMessage } from "@solana/wallet-standard-util";
import bs58 from "bs58";
import Provider, {
  errors,
  type InteractionResults,
  type JWK,
} from "oidc-provider";
import {
  brokerCallback,
  WALLET_BROKER_CLIENT,
  WALLET_PATH,
} from "../../packages/keycloak/providers.ts";
import { walletAdapter } from "./adapter.ts";
import { walletCopy, type WalletLocale } from "./copy.ts";

const attemptSeconds = 300;
const interactionPath = new RegExp(
  `^${WALLET_PATH}/interaction/([A-Za-z0-9_-]{16,128})$`,
);
const resumePath = new RegExp(`^${WALLET_PATH}/auth/[A-Za-z0-9_-]{16,128}$`);
const rules: Record<string, string> = {
  [`${WALLET_PATH}/auth`]: "GET",
  [`${WALLET_PATH}/token`]: "POST",
  [`${WALLET_PATH}/jwks`]: "GET",
  [`${WALLET_PATH}/.well-known/openid-configuration`]: "GET",
};

const attribute = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;");

async function formData(req: IncomingMessage) {
  if (
    req.headers["content-type"]?.split(";")[0] !==
    "application/x-www-form-urlencoded"
  )
    return undefined;
  let body = "";
  for await (const chunk of req) {
    body += String(chunk);
    if (body.length > 1_024) return undefined;
  }
  return new URLSearchParams(body);
}

type WalletConfig = {
  origin: string;
  clientSecret: string;
  cookieKey: string;
  signingKey: JWK;
  browser: Uint8Array;
};

export function createWalletServer(config: WalletConfig) {
  const origin = new URL(config.origin);
  const issuer = origin.origin + WALLET_PATH;
  const secure = origin.protocol === "https:";
  const provider = new Provider(issuer, {
    adapter: walletAdapter(),
    clients: [
      {
        client_id: WALLET_BROKER_CLIENT,
        client_secret: config.clientSecret,
        redirect_uris: [brokerCallback(origin.origin, "solana")],
        response_types: ["code"],
        grant_types: ["authorization_code"],
        token_endpoint_auth_method: "client_secret_basic",
      },
    ],
    cookies: {
      keys: [config.cookieKey],
      names: {
        interaction: "fv_wallet_interaction",
        resume: "fv_wallet_resume",
        session: "fv_wallet_session",
      },
      short: { httpOnly: true, sameSite: "lax", signed: true, secure },
      // Every authorization requires a fresh wallet proof.
      long: {
        path: `${WALLET_PATH}/session`,
        httpOnly: true,
        sameSite: "lax",
        signed: true,
        secure,
      },
    },
    features: {
      devInteractions: { enabled: false },
      userinfo: { enabled: false },
      rpInitiatedLogout: { enabled: false },
    },
    jwks: { keys: [config.signingKey] },
    pkce: { required: () => true },
    scopes: ["openid", "profile"],
    claims: { profile: ["preferred_username"] },
    ttl: {
      Interaction: attemptSeconds,
      AuthorizationCode: 60,
      IdToken: 60,
      AccessToken: 60,
      Grant: 120,
      Session: 60,
    },
    interactions: {
      url: (_ctx, { uid }) => `${WALLET_PATH}/interaction/${uid}`,
    },
    findAccount: (_ctx, accountId) => ({
      accountId,
      claims: () => ({ sub: accountId, preferred_username: accountId }),
    }),
    renderError: (ctx) => {
      ctx.body = walletCopy["pt-BR"].invalid;
    },
  });
  provider.proxy = true;
  provider.on("server_error", () =>
    console.error("Wallet identity request failed."),
  );
  const oidc = provider.callback();
  const pending = new Set<string>();

  async function finish(
    req: IncomingMessage,
    res: ServerResponse,
    result: InteractionResults,
  ) {
    const next = new URL(
      await provider.interactionResult(req, res, result, {
        mergeWithLastSubmission: false,
      }),
    );
    if (next.origin !== origin.origin || !resumePath.test(next.pathname))
      throw new Error("Wallet continuation is invalid.");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ next: next.pathname }));
  }

  function page(
    res: ServerResponse,
    locale: WalletLocale,
    status: number,
    form = "",
  ) {
    const copy = walletCopy[locale];
    res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
    res.end(
      `<!doctype html><html lang="${locale}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${copy.title} · Founder Village</title><link rel="stylesheet" href="${WALLET_PATH}/wallet.css"><main><p class="brand">Founder Village</p><h1>${copy.title}</h1>${form || `<p>${copy.invalid}</p>`}</main></html>`,
    );
  }

  async function interact(
    req: IncomingMessage,
    res: ServerResponse,
    uid: string,
  ) {
    let locale: WalletLocale = "pt-BR";
    try {
      const details = await provider.interactionDetails(req, res);
      locale = /^en(?:[ -]|$)/i.test(String(details.params.ui_locales ?? ""))
        ? "en"
        : "pt-BR";
      if (
        details.uid !== uid ||
        details.prompt.name !== "login" ||
        details.result ||
        !details.exp ||
        details.exp <= Date.now() / 1_000
      )
        return page(res, locale, 410);

      const copy = walletCopy[locale];
      const input = {
        domain: origin.host,
        uri: `${issuer}/auth`,
        statement: copy.statement,
        version: "1" as const,
        nonce: createHmac("sha256", config.cookieKey)
          .update(`siws:${uid}`)
          .digest("hex"),
        issuedAt: new Date(
          (details.exp - attemptSeconds) * 1_000,
        ).toISOString(),
        expirationTime: new Date(details.exp * 1_000).toISOString(),
      };
      if (req.method === "GET") {
        return page(
          res,
          locale,
          200,
          `
        <p>${copy.instructions}</p>
        <form id="wallet-form" method="post" data-input="${attribute(JSON.stringify(input))}">
          <label for="wallets">${copy.select}</label><select id="wallets" disabled></select>
          <button id="sign" disabled>${copy.continue}</button>
        </form>
        <form id="cancel-form" method="post"><button class="cancel" type="submit" name="cancel" value="1">${copy.cancel}</button></form>
        <p id="status" role="status"></p>
        <script type="module" src="${WALLET_PATH}/wallet.js"></script>`,
        );
      }

      if (req.headers.origin !== origin.origin) {
        res.writeHead(403).end();
        return;
      }
      const proof = await formData(req);
      if (details.exp <= Date.now() / 1_000) return page(res, locale, 410);
      if (proof?.get("cancel") === "1") {
        await finish(req, res, { error: "access_denied" });
        return;
      }
      const address = proof?.get("address") ?? "";
      const signature = proof?.get("signature") ?? "";
      if (!validProof(input, address, signature))
        return void res.writeHead(400).end();

      const grant = new provider.Grant({
        accountId: address,
        clientId: WALLET_BROKER_CLIENT,
      });
      grant.addOIDCScope("openid profile");
      const grantId = await grant.save();
      await finish(req, res, {
        login: { accountId: address, remember: false },
        consent: { grantId },
      });
    } catch (error) {
      if (!(error instanceof errors.SessionNotFound))
        console.error("Wallet identity interaction failed.");
      if (!res.headersSent) page(res, locale, 410);
      else res.end();
    }
  }

  return createServer(
    { requestTimeout: 10_000, headersTimeout: 5_000 },
    (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "same-origin");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      );
      const path = req.url?.split("?")[0] ?? "";
      // Treat the configured public origin as authoritative behind the tunnel.
      req.headers.host = origin.host;
      req.headers["x-forwarded-host"] = origin.host;
      req.headers["x-forwarded-proto"] = origin.protocol.slice(0, -1);

      if (req.method === "GET" && path === `${WALLET_PATH}/wallet.js`) {
        res
          .writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" })
          .end(config.browser);
      } else if (req.method === "GET" && path === `${WALLET_PATH}/wallet.css`) {
        res
          .writeHead(200, { "Content-Type": "text/css; charset=utf-8" })
          .end(stylesheet);
      } else if (
        rules[path] === req.method ||
        (req.method === "GET" && resumePath.test(path))
      ) {
        Object.assign(req, {
          baseUrl: WALLET_PATH,
          url: req.url!.slice(WALLET_PATH.length),
        });
        void oidc(req, res).catch(() => {
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
      } else {
        const uid = interactionPath.exec(path)?.[1];
        if (!uid || (req.method !== "GET" && req.method !== "POST")) {
          res.writeHead(404).end();
        } else if (req.method === "POST") {
          if (pending.has(uid)) return void res.writeHead(409).end();
          pending.add(uid);
          void interact(req, res, uid).finally(() => pending.delete(uid));
        } else {
          void interact(req, res, uid);
        }
      }
    },
  );
}

function validProof(
  input: Omit<Parameters<typeof createSignInMessage>[0], "address">,
  address: string,
  signature: string,
) {
  if (
    address.length < 32 ||
    address.length > 44 ||
    signature.length < 64 ||
    signature.length > 88
  )
    return false;
  const key = bs58.decodeUnsafe(address);
  const bytes = bs58.decodeUnsafe(signature);
  return (
    key?.length === 32 &&
    bytes?.length === 64 &&
    ed25519.verify(bytes, createSignInMessage({ ...input, address }), key, {
      zip215: false,
    })
  );
}

const stylesheet = `
  :root { color-scheme: dark; font-family: system-ui, sans-serif; background: #080f0c; color: #edf5e9; }
  body { margin: 0; padding: 24px; }
  main { max-width: 28rem; margin: 8vh auto; padding: 24px; border: 1px solid #2b4534; border-radius: 18px; background: #101c15; }
  h1 { font: 2rem Georgia, serif; } .brand { color: #c8f77b; font-weight: 700; }
  form { display: grid; gap: 10px; margin-top: 16px; } p { line-height: 1.55; }
  select,button { font: inherit; min-height: 44px; padding: 8px; border: 1px solid #5c7963; border-radius: 8px; }
  button { font-weight: 700; background: #c8f77b; color: #14220c; cursor: pointer; }
  button.cancel { color: #edf5e9; background: transparent; } button:disabled { opacity: 0.55; cursor: default; }
  :focus-visible { outline: 2px solid #c8f77b; outline-offset: 3px; }
`;
