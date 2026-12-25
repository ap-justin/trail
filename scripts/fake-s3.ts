// A small stand-in for a private S3 bucket, held in memory: for the tests, and by hand for a local preview.
// Start it with `pnpm exec tsx scripts/fake-s3.ts 9100`; it prints the FILES_* variables to start trail with.
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

export const FAKE_BUCKET = "trail-files";
const ACCESS_KEY_ID = "fake-key-id";
// fetch takes no Host of its own, so the tests' fetch says here which host was asked for
const ASKED_HOST = "x-asked-host";

type Method = "PUT" | "GET" | "DELETE";
/** How a call goes wrong: an HTTP status, a connection cut, or no answer at all. */
export type Failure = 500 | 503 | "cut" | "silent";

const signature =
  /^AWS4-HMAC-SHA256 Credential=([^/]+)\/\d{8}\/auto\/s3\/aws4_request, ?SignedHeaders=([a-z0-9;-]+), ?Signature=[0-9a-f]{64}$/;

/** Why a real bucket would refuse the request, or null. */
function problemWith(req: IncomingMessage): string | null {
  const found = signature.exec(req.headers.authorization ?? "");
  if (found?.[1] !== ACCESS_KEY_ID) return "AccessDenied";
  const signed = found[2]?.split(";") ?? [];
  const needed = ["host", "x-amz-content-sha256", "x-amz-date"];
  if (!needed.every((name) => signed.includes(name) && req.headers[name])) {
    return "AccessDenied";
  }
  // the bucket is named by the host, never by the path
  const host = req.headers[ASKED_HOST] ?? req.headers.host;
  if (!String(host).startsWith(`${FAKE_BUCKET}.`)) return "NoSuchBucket";
  // a body of no declared length is one S3 won't take
  if (
    req.method === "PUT" &&
    (req.headers["content-length"] === undefined ||
      req.headers["transfer-encoding"] !== undefined)
  ) {
    return "MissingContentLength";
  }
  return null;
}

/** Listens on 127.0.0.1 and a free port unless `port` is given. */
export async function startFakeS3({ port = 0 }: { port?: number } = {}) {
  const objects = new Map<string, Buffer>();
  const calls: { method: string; name: string }[] = [];
  const failures = new Map<Method, Failure>();
  const refusals: string[] = [];

  const server = createServer(async (req, res) => {
    const method = req.method as Method;
    const name = (req.url ?? "/").slice(1);
    calls.push({ method, name });
    const failure = failures.get(method);
    if (failure === "silent") return;
    if (failure === "cut") {
      req.socket.destroy();
      return;
    }
    const problem = problemWith(req);
    if (failure || problem) {
      if (problem) refusals.push(problem);
      req.resume();
      res.writeHead(failure ?? 403, { "content-type": "application/xml" });
      res.end(`<Error><Code>${problem ?? "InternalError"}</Code></Error>`);
      return;
    }
    if (method === "PUT") {
      const chunks: Buffer[] = [];
      try {
        for await (const chunk of req) chunks.push(chunk);
      } catch {
        return; // cut off mid-body: S3 keeps nothing
      }
      objects.set(name, Buffer.concat(chunks));
      res.writeHead(200).end();
      return;
    }
    if (method === "DELETE") {
      objects.delete(name);
      res.writeHead(204).end();
      return;
    }
    const object = objects.get(name);
    if (!object) {
      res.writeHead(404).end("<Error><Code>NoSuchKey</Code></Error>");
      return;
    }
    res.writeHead(200, { "content-length": object.length }).end(object);
  });
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  const { port: bound } = server.address() as AddressInfo;

  return {
    /** What trail is configured with to use it. */
    storage: {
      endpoint: `http://localhost:${bound}`,
      bucket: FAKE_BUCKET,
      accessKeyId: ACCESS_KEY_ID,
      secretAccessKey: "fake-secret",
    },
    /** A fetch that finds the server without a DNS that knows bucket.localhost. */
    fetch: ((input, init) => {
      const url = new URL(String(input));
      const host = url.host;
      url.hostname = "127.0.0.1";
      return realFetch(url, {
        ...init,
        headers: {
          ...(init?.headers as Record<string, string>),
          [ASKED_HOST]: host,
        },
      });
    }) as typeof fetch,
    objects,
    /** Every call received, refused ones included. */
    calls,
    /** Why it refused calls a real bucket would refuse too; a test wants none. */
    refusals,
    /** Makes every call of `method` fail this way until told null. */
    fail(method: Method, failure: Failure | null) {
      if (failure === null) failures.delete(method);
      else failures.set(method, failure);
    },
    close: () =>
      new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}

// taken now: a test file may replace the global one
const realFetch = globalThis.fetch;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { storage } = await startFakeS3({
    port: Number(process.argv[2] ?? 9100),
  });
  console.log(
    [
      `FILES_ENDPOINT=${storage.endpoint}`,
      `FILES_BUCKET=${storage.bucket}`,
      `FILES_ACCESS_KEY_ID=${storage.accessKeyId}`,
      `FILES_SECRET_ACCESS_KEY=${storage.secretAccessKey}`,
    ].join("\n"),
  );
}
