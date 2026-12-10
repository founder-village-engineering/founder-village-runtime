import type { FastifyInstance, FastifyReply } from "fastify";
import { denied } from "../../packages/auth/index.ts";
import {
  originAllowed,
  registeredOrigin,
} from "../../packages/frontends/index.ts";
import { applicationId } from "../../packages/frontend-contracts/founder-village-app/index.ts";

declare module "fastify" {
  interface FastifyContextConfig {
    presenceSameOrigin?: boolean;
  }
}

const methods = new Set(["GET", "POST", "OPTIONS"]);
const operationsMethods = new Set([...methods, "PATCH", "PUT", "DELETE"]);
const bountiesMethods = new Set([...methods, "DELETE"]);
const operationsPath =
  /^\/(?:v1\/)?api\/admin\/founder-village\/(?:crm|banco)(?:\/|$)/;
const platformOrigins = new Set([
  "https://founder-village.klausos.com",
  "https://foundervillage.xyz",
]);
const headers = new Set([
  "authorization",
  "content-type",
  "idempotency-key",
  "x-application-id",
  "x-tenant-id",
]);

function apply(
  reply: FastifyReply,
  origin: string,
  preflightMethods?: Set<string>,
) {
  reply.header("access-control-allow-origin", origin);
  reply.header(
    "access-control-expose-headers",
    "API-Version, Deprecation, Sunset, Link",
  );
  reply.header(
    "vary",
    preflightMethods
      ? "Origin, Access-Control-Request-Method, Access-Control-Request-Headers"
      : "Origin",
  );
  if (preflightMethods) {
    reply.header(
      "access-control-allow-methods",
      [...preflightMethods].join(", "),
    );
    reply.header("access-control-allow-headers", [...headers].join(", "));
    reply.header("access-control-max-age", "600");
  }
}

export function installFrontendCors(app: FastifyInstance): void {
  app.addHook("onRequest", async (request, reply) => {
    if (request.routeOptions.config?.presenceSameOrigin) return;
    const origin = request.headers.origin;
    if (!origin) return;
    const path = request.url.split("?", 1)[0]!;
    const operations = operationsPath.test(path);
    const platform = platformOrigins.has(origin) && operations;
    if (request.method === "OPTIONS") {
      const allowedMethods = operations
        ? operationsMethods
        : /^(?:\/v1)?\/members\/admin\/bounties$/.test(path)
          ? bountiesMethods
          : methods;
      const requestedMethod = request.headers["access-control-request-method"];
      const requestedHeaders = String(
        request.headers["access-control-request-headers"] ?? "",
      )
        .split(",")
        .map((value) => value.trim().toLowerCase())
        .filter(Boolean);
      if (
        (!platform && !registeredOrigin(origin, request.url)) ||
        typeof requestedMethod !== "string" ||
        !allowedMethods.has(requestedMethod.toUpperCase()) ||
        requestedHeaders.some((value) => !headers.has(value))
      )
        denied(403);
      apply(reply, origin, allowedMethods);
      await reply.code(204).send();
      return reply;
    }
    const application = request.headers["x-application-id"];
    if (
      typeof application !== "string" ||
      (!(platform && application === applicationId) &&
        !originAllowed(application, origin, request.url))
    )
      denied(403);
    apply(reply, origin);
  });
}
