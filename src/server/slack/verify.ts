import { createHmac, timingSafeEqual } from "node:crypto";

const MAX_TIMESTAMP_SKEW_SECONDS = 300;
const digitsOnly = /^\d+$/;

/**
 * Verifies a Slack Events API request using the `v0` HMAC-SHA256 signing scheme
 * against the exact raw body bytes and rejects timestamps skewed more than 5 minutes.
 */
export function verifySlackSignature({
  signingSecret,
  timestamp,
  signature,
  rawBody,
  now = Date.now,
}: {
  signingSecret: string;
  timestamp: string | undefined;
  signature: string | undefined;
  rawBody: Uint8Array | string;
  now?: () => number;
}): boolean {
  if (!timestamp || !signature || !digitsOnly.test(timestamp)) return false;
  if (!signature.startsWith("v0=")) return false;

  const requestSeconds = Number(timestamp);
  const nowSeconds = Math.floor(now() / 1000);
  if (Math.abs(nowSeconds - requestSeconds) > MAX_TIMESTAMP_SKEW_SECONDS) {
    return false;
  }

  const hmac = createHmac("sha256", signingSecret);
  hmac.update(`v0:${timestamp}:`);
  hmac.update(rawBody);
  const expected = `v0=${hmac.digest("hex")}`;

  const expectedBytes = Buffer.from(expected, "utf8");
  const actualBytes = Buffer.from(signature, "utf8");
  if (expectedBytes.length !== actualBytes.length) return false;
  return timingSafeEqual(expectedBytes, actualBytes);
}
