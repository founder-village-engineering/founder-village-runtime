import { createHash, createHmac, timingSafeEqual } from "node:crypto";
export const TOKEN = /^[A-Za-z0-9_-]{20,200}\.[A-Za-z0-9_-]{20,200}$/;
export const COOKIE = "__Secure-fv-onboarding";
export const MAX_SELFIE_BYTES = 300 * 1024;
export const SESSION_SECONDS = 60 * 60;

export function tokenHash(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export function sign(hash: string, usedAt: number, secret: string) {
  return createHmac("sha256", secret)
    .update(`presence-onboarding-v1:${hash}:${usedAt}`)
    .digest("base64url");
}

export function readSession(
  cookie: string | undefined,
  hash: string,
  secret: string,
) {
  const value = cookie
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1);
  const match = /^(\d{1,15})\.([A-Za-z0-9_-]{43})$/.exec(value ?? "");
  if (!match?.[2]) return undefined;
  const usedAt = Number(match[1]);
  if (usedAt > Date.now() || Date.now() >= usedAt + SESSION_SECONDS * 1000)
    return undefined;
  return timingSafeEqual(
    Buffer.from(match[2]),
    Buffer.from(sign(hash, usedAt, secret)),
  )
    ? usedAt
    : undefined;
}

export function isOnboardingJpeg(bytes: Buffer) {
  if (
    bytes.length < 12 ||
    bytes.length > MAX_SELFIE_BYTES ||
    bytes.readUInt16BE(0) !== 0xffd8 ||
    bytes.readUInt16BE(bytes.length - 2) !== 0xffd9
  )
    return false;
  let offset = 2;
  let hasFrame = false;
  while (offset + 4 < bytes.length) {
    if (bytes[offset++] !== 0xff) return false;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === undefined || offset + 2 > bytes.length) return false;
    const size = bytes.readUInt16BE(offset);
    if (size < 2 || offset + size > bytes.length - 2) return false;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (
        size < 11 ||
        bytes.readUInt16BE(offset + 3) === 0 ||
        bytes.readUInt16BE(offset + 5) === 0
      )
        return false;
      hasFrame = true;
    }
    if (marker === 0xda)
      return hasFrame && size >= 6 && offset + size < bytes.length - 2;
    if (marker < 0xc0 || marker === 0xd8 || marker === 0xd9) return false;
    offset += size;
  }
  return false;
}
export const messages: Partial<Record<string, string>> = {
  profile: "Enter your full name, company and a bio up to 280 characters.",
  phone: "Enter a WhatsApp number with the country code.",
  "phone-taken": "That phone number is already in use.",
  linkedin: "Enter an HTTPS LinkedIn profile link.",
  terms: "Accept the terms and type your name to sign.",
  consent: "Accept the photo consent to continue.",
  photo: "Upload a valid JPEG photo under 300 KB.",
  account: "Sign in with the verified email address on your invitation.",
};
