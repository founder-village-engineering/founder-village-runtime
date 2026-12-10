import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from "node:crypto";
const reasons = ["day_pass", "event", "member_guest", "other"] as const;
type Reason = (typeof reasons)[number];
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const kioskPattern = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
export const cookieAttributes = "Path=/; HttpOnly; SameSite=Lax; Secure";
const validText = (value: unknown, max: number, min = 1) => {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text.length >= min &&
    text.length <= max &&
    !/[\x00-\x1f\x7f]/.test(text)
    ? text
    : undefined;
};
type Detail = {
  reason: Reason;
  memberName?: string;
  otherText?: string;
  kiosk?: string;
};
export type Visit =
  | { intent: "lookup"; email: string }
  | { intent: "suggest"; prefix: string; kiosk: string }
  | ({ intent: "known"; email?: string; personId?: string } & Detail)
  | ({
      intent: "register";
      email: string;
      returning: boolean;
      firstName: string;
      lastName: string;
      whatsapp?: string;
    } & Detail);
export type Welcome = { email: string; firstName: string };
export type Result =
  | { status: "rate" | "unknown" }
  | { status: "lookup"; next: "reason" | "register" }
  | {
      status: "suggest";
      matches: { name: string; email: string; personId: string }[];
    }
  | {
      status: "checked_in";
      duplicate: boolean;
      expires: number;
      welcome: Welcome | null;
    };

function tokenCipherKey(secret: string) {
  return createHmac("sha256", secret)
    .update("presence-visit-suggestion")
    .digest();
}

export function seal(secret: string, kiosk: string, personId: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", tokenCipherKey(secret), iv);
  cipher.setAAD(Buffer.from(kiosk));
  const data = Buffer.concat([
    cipher.update(JSON.stringify({ personId, expires: Date.now() + 120_000 })),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64url");
}

function open(secret: string, kiosk: string, token: string) {
  if (!/^[A-Za-z0-9_-]{38,400}$/.test(token)) return undefined;
  try {
    const raw = Buffer.from(token, "base64url");
    if (raw.toString("base64url") !== token) return undefined;
    const cipher = createDecipheriv(
      "aes-256-gcm",
      tokenCipherKey(secret),
      raw.subarray(0, 12),
    );
    cipher.setAAD(Buffer.from(kiosk));
    cipher.setAuthTag(raw.subarray(12, 28));
    const data = JSON.parse(
      Buffer.concat([
        cipher.update(raw.subarray(28)),
        cipher.final(),
      ]).toString(),
    );
    return typeof data.personId === "string" && data.expires > Date.now()
      ? data.personId
      : undefined;
  } catch {
    return undefined;
  }
}

export function maskedEmail(email: string) {
  const [name, domain] = email.split("@");
  return name && domain ? `${name[0]}•••@${domain[0]}•••` : "";
}

export function parse(
  body: Record<string, unknown>,
  kiosk: string | undefined,
  secret: string,
): Visit | null {
  const email = validText(body.email, 120)?.toLowerCase();
  const address = email && emailPattern.test(email) ? email : undefined;
  if (body.intent === "lookup")
    return address ? { intent: "lookup", email: address } : null;
  if (body.intent === "suggest") {
    const prefix = validText(body.q, 80, 3)?.toLowerCase();
    return kiosk && prefix ? { intent: "suggest", prefix, kiosk } : null;
  }

  const reason = reasons.find((value) => value === body.reason);
  if (!reason) return null;
  const memberName =
    reason === "member_guest" ? validText(body.member_name, 120, 2) : undefined;
  const otherText =
    reason === "other" ? validText(body.other_text, 200) : undefined;
  if (
    (reason === "member_guest" && !memberName) ||
    (reason === "other" && !otherText)
  )
    return null;
  const detail = { reason, memberName, otherText, kiosk };
  if (body.intent === "known") {
    if (body.token !== undefined) {
      const personId =
        !body.email &&
        kiosk &&
        typeof body.token === "string" &&
        open(secret, kiosk, body.token);
      return personId ? { intent: "known", personId, ...detail } : null;
    }
    return address ? { intent: "known", email: address, ...detail } : null;
  }

  if (
    (body.intent !== undefined && body.intent !== "register") ||
    typeof body.returning !== "boolean"
  )
    return null;
  const firstName = validText(body.first_name, 80);
  const lastName = validText(body.last_name, 80);
  if (!address || !firstName || !lastName) return null;
  let whatsapp: string | undefined;
  if (
    body.whatsapp != null &&
    !(typeof body.whatsapp === "string" && !body.whatsapp.trim())
  ) {
    whatsapp = validText(body.whatsapp, 40);
    if (
      !whatsapp ||
      !/^\+?[0-9][0-9 ().-]*$/.test(whatsapp) ||
      !/^\d{8,15}$/.test(whatsapp.replace(/\D/g, ""))
    )
      return null;
  }
  return {
    intent: "register",
    email: address,
    returning: body.returning,
    firstName,
    lastName,
    whatsapp,
    ...detail,
  };
}

export function welcomeCookie(secret: string, expires: number) {
  const payload = Buffer.from(
    JSON.stringify({
      exp: Math.floor(expires / 1000),
      purpose: "visit-welcome",
    }),
  ).toString("base64url");
  const signature = createHmac("sha256", secret)
    .update(`visit-welcome.${payload}`)
    .digest("base64url");
  return `fh_visit=${payload}.${signature}; Expires=${new Date(expires).toUTCString()}; ${cookieAttributes}`;
}

export type Options = {
  secret: string;
  submit: (input: {
    visit: Visit;
    ip: string;
    emailKey?: string;
    sendWelcome: boolean;
  }) => Promise<Result>;
  welcome?: (data: Welcome) => Promise<void>;
};

export function presenceWelcomeSender(
  apiKey: string | undefined,
  from: string | undefined,
) {
  if (!apiKey || !from) return undefined;
  return async ({ email, firstName }: Welcome) => {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: email,
        subject: "Welcome to Founder Haus",
        text: `Hi ${firstName || "there"},\n\nThanks for visiting Founder Haus. We're glad you stopped by!\n\nFounder Haus`,
      }),
    });
    if (!response.ok) throw new Error("Welcome email delivery failed");
  };
}
