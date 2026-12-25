import { createHash, createHmac } from "node:crypto";

export type Credentials = { accessKeyId: string; secretAccessKey: string };

/** The payload hash that tells S3 the body isn't covered by the signature, so it can be streamed. */
export const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";

const hmac = (key: string | Buffer, text: string) =>
  createHmac("sha256", key).update(text).digest();

/**
 * The headers of an S3 request signed with AWS Signature Version 4: `headers`,
 * every one of which the signature covers, with host, x-amz-date,
 * x-amz-content-sha256 and authorization. The URL has no query, and its path
 * is sent as it is written, so a caller passes one that needs no encoding.
 */
export function signedHeaders({
  method,
  url,
  headers = {},
  payloadHash = UNSIGNED_PAYLOAD,
  region,
  credentials,
  now,
}: {
  method: string;
  url: URL;
  headers?: Record<string, string>;
  payloadHash?: string;
  region: string;
  credentials: Credentials;
  now: Date;
}): Record<string, string> {
  // 2013-05-24T00:00:00.000Z as 20130524T000000Z
  const stamp = now.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const all: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(headers).map(([name, value]) => [
        name.toLowerCase(),
        value.trim(),
      ]),
    ),
    host: url.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": stamp,
  };
  const names = Object.keys(all).sort();
  const signed = names.join(";");
  const canonical = [
    method,
    url.pathname,
    "",
    ...names.map((name) => `${name}:${all[name]}`),
    "",
    signed,
    payloadHash,
  ].join("\n");
  const day = stamp.slice(0, 8);
  const scope = `${day}/${region}/s3/aws4_request`;
  const toSign = [
    "AWS4-HMAC-SHA256",
    stamp,
    scope,
    createHash("sha256").update(canonical).digest("hex"),
  ].join("\n");
  const key = [region, "s3", "aws4_request"].reduce(
    hmac,
    hmac(`AWS4${credentials.secretAccessKey}`, day),
  );
  return {
    ...all,
    authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope},SignedHeaders=${signed},Signature=${hmac(key, toSign).toString("hex")}`,
  };
}
