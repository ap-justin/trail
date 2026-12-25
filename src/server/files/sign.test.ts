import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { signedHeaders } from "./sign.js";

// the worked examples of "Authenticating Requests: Using the Authorization Header"
// in the Amazon S3 API reference, with the keys and signatures printed there
const example = {
  region: "us-east-1",
  credentials: {
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  },
  now: new Date("2013-05-24T00:00:00Z"),
};
const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const signatureOf = (headers: Record<string, string>) =>
  headers.authorization?.split("Signature=")[1];

test("a GET is signed as AWS's own example is", () => {
  const headers = signedHeaders({
    ...example,
    method: "GET",
    url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
    headers: { Range: "bytes=0-9" },
    payloadHash: sha256(""),
  });
  expect(signatureOf(headers)).toBe(
    "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
  );
});

test("a PUT is signed as AWS's own example is", () => {
  const headers = signedHeaders({
    ...example,
    method: "PUT",
    url: new URL("https://examplebucket.s3.amazonaws.com/test%24file.text"),
    headers: {
      Date: "Fri, 24 May 2013 00:00:00 GMT",
      "x-amz-storage-class": "REDUCED_REDUNDANCY",
    },
    payloadHash: sha256("Welcome to Amazon S3."),
  });
  expect(signatureOf(headers)).toBe(
    "98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd",
  );
});
