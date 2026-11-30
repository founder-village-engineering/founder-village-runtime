import { resolve4 } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";

export const identityOrigin = "https://id.foundervillage.org";

export async function publicIdentityRequest(
  input: URL | string,
  init: RequestInit = {},
): Promise<Response> {
  const url = new URL(input);
  if (url.origin !== identityOrigin || url.username || url.password)
    throw new Error("Expected the public Founder identity origin.");
  if ((init.method ?? "GET") !== "GET" && init.method !== "POST")
    throw new Error("Unsupported identity probe method.");
  if (init.body != null && !(init.body instanceof URLSearchParams))
    throw new Error("Unsupported identity probe body.");
  const signal = init.signal ?? AbortSignal.timeout(15_000);
  try {
    return await fetch(url, { ...init, redirect: "manual", signal });
  } catch (error) {
    const code = (error as { cause?: NodeJS.ErrnoException }).cause?.code;
    if (code !== "ENOTFOUND" && code !== "EAI_AGAIN") throw error;
  }
  // A new Tunnel record can reach DNS before a cached negative OS lookup expires.
  // Change only address resolution. Node still validates the actual hostname and SNI.
  const [address] = await resolve4(url.hostname);
  if (!address) throw new Error("Founder identity DNS is unavailable.");
  return new Promise((resolve, reject) => {
    const headers = new Headers(init.headers);
    if (init.body instanceof URLSearchParams && !headers.has("content-type"))
      headers.set(
        "content-type",
        "application/x-www-form-urlencoded;charset=UTF-8",
      );
    const request = httpsRequest(
      url,
      {
        method: init.method ?? "GET",
        headers: Object.fromEntries(headers),
        family: 4,
        lookup: (_name, _options, done) => done(null, address, 4),
        signal,
      },
      (res) => {
        const headers = new Headers();
        for (let i = 0; i < res.rawHeaders.length; i += 2)
          headers.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!);
        const status = res.statusCode ?? 500;
        const empty = [204, 205, 304].includes(status);
        if (empty) res.resume();
        resolve(
          new Response(
            empty ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>),
            { status, headers },
          ),
        );
      },
    );
    request.once("error", reject);
    request.end(init.body?.toString());
  });
}
