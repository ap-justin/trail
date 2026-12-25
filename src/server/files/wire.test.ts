import { createHash } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { afterAll, expect, test, vi } from "vitest";
import { startFakeS3 } from "../../../scripts/fake-s3.js";
import { FILE_MAX_BYTES, file } from "../db/schema.js";
import { setupTestApp } from "../test-app.js";
import { createFileStore } from "./store.js";

// what only a real connection shows: when an answer comes, and what a sender that leaves does

const s3 = await startFakeS3();
afterAll(() => s3.close());
/** Answers the next downloads in the bucket's place, while set. */
let answerGet: ((signal: AbortSignal) => Promise<Response>) | undefined;
const bucketFetch: typeof fetch = (input, init) =>
  answerGet && init?.method === "GET"
    ? answerGet(init.signal as AbortSignal)
    : s3.fetch(input, init);
const { app, db, bot, request, addProject } = setupTestApp({
  fileStore: createFileStore({ ...s3.storage, fetch: bucketFetch }),
});
const { key: item } = (await (
  await request("POST", "/api/v1/items", {
    json: { type: "issue", product: addProject("Wire").key, title: "t" },
  })
).json()) as { key: string };

const port = await new Promise<number>((resolve) => {
  const server = serve(
    { fetch: app.fetch, port: 0, hostname: "127.0.0.1" },
    (info: AddressInfo) => resolve(info.port),
  );
  afterAll(() => void server.close());
});

function send(method: string, path: string, headers: Record<string, string>) {
  const req = httpRequest({
    host: "127.0.0.1",
    port,
    method,
    path,
    agent: false,
    headers: { authorization: `Bearer ${bot.key}`, ...headers },
  });
  const answer = new Promise<{ res: IncomingMessage; body: Buffer }>(
    (resolve, reject) => {
      req.on("error", reject);
      req.on("response", async (res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({ res, body: Buffer.concat(chunks) });
      });
    },
  );
  return { req, answer };
}
const upload = (headers: Record<string, string>) =>
  send("POST", `/api/v1/items/${item}/files?name=big.bin`, headers);

test("10 MB goes in and comes out whole, and HEAD answers without it", async () => {
  const bytes = Buffer.alloc(FILE_MAX_BYTES, "trail");
  const { req, answer } = upload({ "content-length": String(bytes.length) });
  req.end(bytes);
  const { res, body } = await answer;
  expect(res.statusCode).toBe(201);
  const { url } = JSON.parse(body.toString());

  const got = send("GET", url, {});
  got.req.end();
  const whole = await got.answer;
  expect(whole.res.headers["content-length"]).toBe(String(bytes.length));
  const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  expect(sha(whole.body)).toBe(sha(bytes));

  const head = send("HEAD", url, {});
  head.req.end();
  const { res: headRes } = await head.answer;
  expect(headRes.statusCode).toBe(200);
  expect(headRes.headers["content-length"]).toBe(String(bytes.length));
});

test("a reader who leaves before storage answers leaves nothing open there, and no failure in the log", async () => {
  const sent = upload({ "content-length": "5" });
  sent.req.end("hello");
  const { url } = JSON.parse((await sent.answer).body.toString());

  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  let call: AbortSignal | undefined;
  let answerNow = (_: Response) => {};
  answerGet = (signal) => {
    call = signal;
    return new Promise((resolve) => {
      answerNow = resolve;
    });
  };
  const { req, answer } = send("GET", url, {});
  answer.catch(() => {});
  req.end();
  await vi.waitFor(() => expect(call).toBeDefined());
  req.destroy();
  await vi.waitFor(() => expect(call?.aborted).toBe(true));
  // an answer already on its way when the call was given up
  const closed = vi.fn();
  answerNow(
    new Response(new ReadableStream({ cancel: closed }), {
      headers: { "content-length": "5" },
    }),
  );
  await vi.waitFor(() => expect(closed).toHaveBeenCalled());
  await new Promise((done) => setImmediate(done));
  expect(log).not.toHaveBeenCalled();
  log.mockRestore();
  answerGet = undefined;
});

test("a file declared too large is refused before any of it is sent", async () => {
  const { req, answer } = upload({
    "content-length": String(FILE_MAX_BYTES + 1),
  });
  req.flushHeaders();
  const { res, body } = await answer;
  expect(res.statusCode).toBe(413);
  expect(JSON.parse(body.toString()).error.code).toBe("payload_too_large");
  req.destroy();
});

test("a body sent in chunks of no declared length is refused", async () => {
  const { req, answer } = upload({ "transfer-encoding": "chunked" });
  req.end("hello");
  expect((await answer).res.statusCode).toBe(411);
});

test("a sender that leaves halfway leaves nothing in storage and nothing to post", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const before = s3.objects.size;
  db.delete(file).run();
  const { req, answer } = upload({ "content-length": "5000000" });
  answer.catch(() => {});
  req.write(Buffer.alloc(1_000_000));
  // the upload has started, so its row is there
  await vi.waitFor(() =>
    expect(db.select().from(file).all()).toMatchObject([
      { state: "uploading" },
    ]),
  );
  req.destroy();
  await vi.waitFor(() =>
    expect(db.select().from(file).all()).toMatchObject([{ state: "deleting" }]),
  );
  expect(s3.objects.size).toBe(before);
  log.mockRestore();
});
