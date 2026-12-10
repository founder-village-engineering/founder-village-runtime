import { randomUUID } from "node:crypto";
import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { denied } from "../../packages/auth/index.ts";
import { secret } from "../../packages/database/index.ts";
import { crmAudit, crmBase, type CrmHandler } from "./crm.ts";
import { adminContext, found, idParam, tenantId } from "./operations.ts";

const limit = 300 * 1024;
const types = ["image/jpeg", "image/png", "image/webp"];
const options = (bucket?: string) => ({
  Bucket: bucket || secret("OBJECT_BUCKET"),
  client: new S3Client({
    region: secret("OBJECT_REGION"),
    endpoint: secret("OBJECT_ENDPOINT"),
    forcePathStyle: true,
    credentials: {
      accessKeyId: secret("OBJECT_ACCESS_KEY"),
      secretAccessKey: secret("OBJECT_SECRET_KEY"),
    },
  }),
});
export function validPhoto(mime: string, bytes: Uint8Array) {
  const data = Buffer.from(bytes);
  return mime === "image/jpeg"
    ? data.length > 3 &&
        data.subarray(0, 3).equals(Buffer.from([255, 216, 255]))
    : mime === "image/png"
      ? data
          .subarray(0, 8)
          .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      : mime === "image/webp" &&
        data.toString("ascii", 0, 4) === "RIFF" &&
        data.toString("ascii", 8, 12) === "WEBP";
}
export async function readPhoto(key: string, bucket?: string) {
  const { Bucket, client } = options(bucket);
  try {
    const result = await client.send(
      new GetObjectCommand({ Bucket, Key: key }),
      { abortSignal: AbortSignal.timeout(5000) },
    );
    if (
      !result.Body ||
      !result.ContentType ||
      !result.ContentLength ||
      result.ContentLength > limit
    )
      denied(404);
    const body = Buffer.from(await result.Body.transformToByteArray());
    if (!validPhoto(result.ContentType, body)) denied(404);
    return { mime: result.ContentType, body };
  } catch (error) {
    if (
      error instanceof Error &&
      (error.name === "NoSuchKey" || error.name === "NotFound")
    )
      denied(404);
    throw error;
  } finally {
    client.destroy();
  }
}

export function registerCrmPhotos(
  app: FastifyInstance,
  db: pg.Pool,
  route: (method: "GET" | "DELETE", path: string, handler: CrmHandler) => void,
) {
  const path = "/people/:id/photo";
  route("GET", path, async ({ c }, req, reply) => {
    const { id } = idParam.parse(req.params);
    const { object_key } = found(
      (
        await c.query(
          "SELECT object_key FROM app.presence_person_photos WHERE tenant_id=$1 AND person_id=$2 ORDER BY updated_at DESC LIMIT 1",
          [tenantId, id],
        )
      ).rows[0],
    );
    const { mime, body } = await readPhoto(object_key);
    reply
      .header("cache-control", "private, no-store")
      .header("x-content-type-options", "nosniff")
      .type(mime);
    return body;
  });
  route("DELETE", path, async (ctx, req) => {
    const { id } = idParam.parse(req.params);
    found(
      (
        await ctx.c.query(
          "UPDATE app.presence_people SET photo_url=NULL,photo_version=coalesce(photo_version,0)+1,updated_at=now() WHERE tenant_id=$1 AND id=$2 RETURNING id",
          [tenantId, id],
        )
      ).rows[0],
    );
    await ctx.c.query(
      "DELETE FROM app.presence_person_photos WHERE tenant_id=$1 AND person_id=$2",
      [tenantId, id],
    );
    await crmAudit(ctx, "photo_update", id, ["photoVersion"]);
    return { removed: true };
  });
  app.register(async (media) => {
    media.addContentTypeParser(
      types,
      { parseAs: "buffer", bodyLimit: limit },
      (_req, body, done) => done(null, body),
    );
    media.post(crmBase + path, { bodyLimit: limit }, (req) =>
      adminContext(db, req, async (ctx) => {
        const { id } = idParam.parse(req.params);
        const mime =
          req.headers["content-type"]?.split(";")[0]?.toLowerCase() ?? "";
        if (!Buffer.isBuffer(req.body) || !validPhoto(mime, req.body))
          denied(400);
        const person = found(
          (
            await ctx.c.query(
              'UPDATE app.presence_people SET photo_version=coalesce(photo_version,0)+1,updated_at=now() WHERE tenant_id=$1 AND id=$2 RETURNING photo_version AS "photoVersion"',
              [tenantId, id],
            )
          ).rows[0],
        );
        const key = `founder-village-app/${tenantId}/presence-photo/${randomUUID()}`;
        const { Bucket, client } = options();
        try {
          await client.send(
            new PutObjectCommand({
              Bucket,
              Key: key,
              ContentType: mime,
              Body: req.body,
            }),
            { abortSignal: AbortSignal.timeout(5000) },
          );
        } finally {
          client.destroy();
        }
        await ctx.c.query(
          "DELETE FROM app.presence_person_photos WHERE tenant_id=$1 AND person_id=$2",
          [tenantId, id],
        );
        await ctx.c.query(
          "INSERT INTO app.presence_person_photos(id,tenant_id,person_id,object_key,mime,updated_at) VALUES($1,$2,$3,$4,$5,now())",
          [randomUUID(), tenantId, id, key, mime],
        );
        await crmAudit(ctx, "photo_update", id, ["photoVersion"]);
        return { personId: id, ...person };
      }),
    );
  });
}
