import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";

export const unavailable = { ok: false, error: "unavailable" };
export const unauthorized = { ok: false, error: "unauthorized" };

export function header(req: FastifyRequest, name: string) {
  const value = req.headers[name];
  return typeof value === "string" ? value : "";
}

export function equal(a: string, b: string) {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

export function signed(secret: string, input: string | Buffer) {
  return createHmac("sha256", secret).update(input).digest("hex");
}

export function hasBearer(req: FastifyRequest, expected: string) {
  const token = /^Bearer\s+(\S+)$/i.exec(header(req, "authorization"))?.[1];
  return Boolean(expected && token && equal(token, expected));
}

export function samePresenceOrigin(req: FastifyRequest, origin: string) {
  const fetchSite = header(req, "sec-fetch-site");
  return (
    req.host === new URL(origin).host &&
    header(req, "origin") === origin &&
    (!fetchSite || fetchSite === "same-origin")
  );
}

export function rawBodies(app: FastifyInstance) {
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "buffer" }, (_req, body, done) =>
    done(null, body),
  );
}
