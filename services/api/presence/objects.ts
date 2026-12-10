import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { secret } from "../../../packages/database/index.ts";

export function presenceObjects(bucket = secret("OBJECT_BUCKET")) {
  const client = new S3Client({
    endpoint: secret("OBJECT_ENDPOINT"),
    region: process.env.OBJECT_REGION ?? "us-east-1",
    forcePathStyle: true,
    credentials: {
      accessKeyId: secret("OBJECT_ACCESS_KEY"),
      secretAccessKey: secret("OBJECT_SECRET_KEY"),
    },
  });
  return {
    async get(key: string) {
      try {
        const result = await client.send(
          new GetObjectCommand({ Bucket: bucket, Key: key }),
        );
        if (
          !result.Body ||
          !result.ContentLength ||
          result.ContentLength > 300 * 1024
        ) {
          if (result.Body && "destroy" in result.Body) result.Body.destroy();
          return null;
        }
        return Buffer.from(await result.Body.transformToByteArray());
      } catch (error) {
        if ((error as { name?: string }).name !== "NoSuchKey") throw error;
        return null;
      }
    },
    async put(key: string, bytes: Buffer, mime: string) {
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: bytes,
          ContentType: mime,
          CacheControl: "private, no-store",
        }),
      );
    },
    async remove(key: string) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    },
  };
}
