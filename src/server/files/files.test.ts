import { eq } from "drizzle-orm";
import { afterAll, afterEach, expect, test, vi } from "vitest";
import { startFakeS3 } from "../../../scripts/fake-s3.js";
import {
  comment,
  FILE_MAX_BYTES,
  file,
  issueEndMail,
  productMember,
} from "../db/schema.js";
import { mcpClients } from "../mcp/test-client.js";
import {
  createBot,
  createKey,
  revokeKey,
  setBotHandler,
} from "../service/keys.js";
import { setupTestApp } from "../test-app.js";
import { jpegClaiming, pngClaiming, SVG } from "../test-images.js";
import { createFileStore } from "./store.js";

// an image is shown only when its header gives a size
const PNG = pngClaiming(40, 30);

const s3 = await startFakeS3();
afterAll(() => s3.close());
const store = createFileStore({ ...s3.storage, fetch: s3.fetch });
const {
  app,
  db,
  bot,
  request,
  addProject,
  addMember,
  published,
  inviteEmail,
  signInWithEmail,
} = setupTestApp({
  fileStore: store,
});
const mcp = mcpClients(app);

const project = addProject("Files");
const other = addProject("Elsewhere");
const helper = createBot(db, "helper");
const elsewhere = createBot(db, "elsewhere", {
  scope: { products: [other.key] },
});
const member = await addMember("files-member", [project.id]);
const outsider = await addMember("files-outsider", [other.id]);

afterEach(() => {
  vi.useRealTimers();
  for (const method of ["PUT", "GET", "DELETE"] as const) s3.fail(method, null);
  // a real bucket would have refused these
  expect(s3.refusals).toEqual([]);
});

// biome-ignore lint/suspicious/noExplicitAny: loose response bodies for field reads
type Body = any;
/** Who sends a request: a bot by key, a person by cookie, or nobody. */
type As = { key: string } | { cookie: string } | null;
const person = { cookie: member };
const authOf = (as: As): Record<string, string> =>
  as === null
    ? {}
    : "key" in as
      ? { authorization: `Bearer ${as.key}` }
      : { cookie: as.cookie, origin: "http://localhost" };

async function newItem(product = project.key): Promise<string> {
  const res = await request("POST", "/api/v1/items", {
    json: { type: "issue", product, title: "with files" },
  });
  return ((await res.json()) as Body).key;
}
const item = await newItem();

const surfaceOf = (as: As) =>
  as !== null && "cookie" in as ? "/api/web" : "/api/v1";

function upload(
  as: As,
  body: Uint8Array | ReadableStream | null,
  {
    on = item,
    name = "shot.png",
    length = body instanceof Uint8Array ? String(body.length) : undefined,
    headers = {},
  }: {
    on?: string;
    name?: string;
    length?: string;
    headers?: Record<string, string>;
  } = {},
) {
  return app.request(
    `${surfaceOf(as)}/items/${on}/files?name=${encodeURIComponent(name)}`,
    {
      method: "POST",
      headers: {
        ...authOf(as),
        ...(length !== undefined && { "content-length": length }),
        ...headers,
      },
      body,
      ...(body instanceof ReadableStream && { duplex: "half" }),
    } as RequestInit,
  );
}

async function uploaded(
  as: As,
  bytes: Uint8Array = PNG,
  options: Parameters<typeof upload>[2] = {},
): Promise<Body> {
  const res = await upload(as, bytes, options);
  const body = (await res.json()) as Body;
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body;
}

const post = (as: As, json: object, on = item, headers = {}) =>
  app.request(`${surfaceOf(as)}/items/${on}/comments`, {
    method: "POST",
    headers: {
      ...authOf(as),
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(json),
  });

const open = (as: As, url: string, init: RequestInit = {}) =>
  app.request(url, { ...init, headers: { ...authOf(as), ...init.headers } });

const refusal = async (res: Response) => ({
  status: res.status,
  code: ((await res.json()) as Body).error?.code,
});

/** A file of `bytes` posted on `on` by the bot. */
async function posted(
  bytes: Uint8Array = PNG,
  options: Parameters<typeof upload>[2] = {},
): Promise<Body> {
  const sent = await uploaded({ key: bot.key }, bytes, options);
  const res = await post(
    { key: bot.key },
    { body: "see", fileIds: [sent.id] },
    options?.on,
  );
  expect(res.status).toBe(201);
  return sent;
}

const text = (value: string) => new TextEncoder().encode(value);
const rows = () => db.select().from(file).all().length;
const comments = () => db.select().from(comment).all().length;

test("a person and a bot upload, post and see each other's files, in the order posted", async () => {
  const one = await uploaded(person, pngClaiming(640, 480), { name: "a.png" });
  expect(one).toEqual({
    id: expect.any(String),
    name: "a.png",
    size: pngClaiming(640, 480).length,
    type: "image/png",
    width: 640,
    height: 480,
    url: `/api/files/${one.id}`,
  });
  const two = await uploaded(person, text("a,b\n"), { name: "b.csv" });
  const res = await post(person, { body: "both", fileIds: [two.id, one.id] });
  expect(res.status).toBe(201);
  expect(((await res.json()) as Body).comment.files).toEqual([two, one]);

  const page = (await (
    await request("GET", `/api/web/items/${item}`, { key: null, ...person })
  ).json()) as Body;
  expect(
    JSON.stringify(page).includes(JSON.stringify([two, one])),
    "the timeline lists them",
  ).toBe(true);

  const listed = (await (
    await request("GET", `/api/v1/items/${item}/comments`)
  ).json()) as Body;
  expect(listed.items.at(-1)).toMatchObject({
    body: "both",
    files: [two, one],
  });

  const mine = await posted();
  const seen = await open(person, mine.url);
  expect(seen.status).toBe(200);
  expect(new Uint8Array(await seen.arrayBuffer())).toEqual(PNG);
  expect((await open({ key: helper.key }, one.url)).status).toBe(200);
});

test("only who can open the item opens its files, and everyone else gets one answer", async () => {
  const { url } = await posted();
  const missing = await open(
    { key: elsewhere.key },
    "/api/files/0199f1c2-7d0a-7c3e-9f1b-8a6d4e2c1f07",
  );
  const missingBody = await missing.text();
  expect(missing.status).toBe(404);
  for (const as of [{ key: elsewhere.key }, { cookie: outsider }]) {
    const res = await open(as, url);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe(missingBody);
  }
  expect((await open(null, url)).status).toBe(401);
  expect((await open({ cookie: "nonsense=1" }, url)).status).toBe(401);
  expect((await open({ key: "trail_nope" }, url)).status).toBe(401);
  // a bad key is refused, not swapped for the browser's session
  expect(
    (await open(person, url, { headers: { authorization: "Bearer trail_no" } }))
      .status,
  ).toBe(401);
});

test("a revoked key, a removed person and a narrowed key lose the file at once, even with its ETag", async () => {
  const { url } = await posted();
  const passing = createBot(db, "passing");
  const key = passing.key;
  const first = await open({ key }, url);
  const etag = first.headers.get("etag") ?? "";
  const cached = { headers: { "if-none-match": etag } };
  expect((await open({ key }, url, cached)).status).toBe(304);
  revokeKey(db, key.split("_")[1] ?? "");
  expect((await open({ key }, url, cached)).status).toBe(401);

  const leaving = await addMember("files-leaving", [project.id]);
  expect((await open({ cookie: leaving }, url, cached)).status).toBe(304);
  const access = db
    .select()
    .from(productMember)
    .where(eq(productMember.productId, project.id))
    .all()
    .at(-1);
  if (!access) throw new Error("no access row");
  db.delete(productMember)
    .where(eq(productMember.inviteId, access.inviteId))
    .run();
  expect((await open({ cookie: leaving }, url, cached)).status).toBe(404);

  // the uploader too: an unposted file goes with the item it was uploaded to
  const scoped = createKey(db, helper.actor.id, { products: [other.key] });
  const own = await uploaded({ key: helper.key });
  expect((await open({ key: helper.key }, own.url)).status).toBe(200);
  expect((await open({ key: scoped.key }, own.url)).status).toBe(404);
});

test("a file not posted yet opens only for whoever uploaded it", async () => {
  const sent = await uploaded(person);
  expect((await open(person, sent.url)).status).toBe(200);
  expect((await open({ key: bot.key }, sent.url)).status).toBe(404);
  await post(person, { fileIds: [sent.id] });
  expect((await open({ key: bot.key }, sent.url)).status).toBe(200);
});

test("a key without the comments action uploads nothing, one without read opens nothing, and nobody uploads to an item they can't open", async () => {
  const reader = createBot(db, "reader", { scope: { actions: ["read"] } });
  const before = rows();
  expect(await refusal(await upload({ key: reader.key }, PNG))).toEqual({
    status: 403,
    code: "forbidden_action",
  });
  expect((await upload({ key: elsewhere.key }, PNG)).status).toBe(404);
  expect((await upload({ cookie: outsider }, PNG)).status).toBe(404);
  expect((await upload(null, PNG)).status).toBe(401);
  // another site's page can't make a signed-in browser upload
  expect(
    (await upload(person, PNG, { headers: { origin: "https://evil.example" } }))
      .status,
  ).toBe(403);
  expect(rows()).toBe(before);

  const writer = createBot(db, "writer", { scope: { actions: ["comments"] } });
  const { url } = await posted();
  expect((await open({ key: writer.key }, url)).status).toBe(403);
});

const HTML = text("<!doctype html><script>alert(document.domain)</script>");
test.each([
  ["HTML named .png", HTML, "page.png", "text/html"],
  ["an SVG", SVG, "drawing.svg", "image/svg+xml"],
  ["HTML", HTML, "page.html", "text/html"],
  ["a PDF", text("%PDF-1.7\n"), "report.pdf", "application/pdf"],
  ["a script", text("alert(1)"), "x.js", "text/javascript"],
])(
  "%s only downloads, whatever its name and type say",
  async (_, bytes, name, type) => {
    const sent = await posted(bytes, {
      name,
      headers: { "content-type": type },
    });
    expect(sent).toMatchObject({
      type: "application/octet-stream",
      width: null,
      height: null,
    });
    const res = await open(person, sent.url);
    expect(Object.fromEntries(res.headers)).toMatchObject({
      "content-type": "application/octet-stream",
      "content-disposition": expect.stringMatching(/^attachment;/),
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cross-origin-resource-policy": "same-origin",
      "cache-control": "private, no-cache",
    });
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
  },
);

test("a PNG named .html is an image, still boxed in, and its name can't break the header", async () => {
  const sent = await posted(PNG, {
    name: 'C:\\dir\\a"\r\nSet-Cookie: x=1;é.html',
    headers: { "content-type": "text/html" },
  });
  const res = await open(person, sent.url);
  expect(Object.fromEntries(res.headers)).toMatchObject({
    "content-type": "image/png",
    "content-disposition": expect.stringMatching(/^inline;/),
    "content-length": String(PNG.length),
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
  });
  expect(res.headers.get("set-cookie")).toBeNull();
});

test("a repeat view and HEAD check access and take nothing from storage", async () => {
  const { url } = await posted();
  const gets = () => s3.calls.filter((c) => c.method === "GET").length;
  const before = gets();
  const head = await open(person, url, { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(head.headers.get("content-length")).toBe(String(PNG.length));
  const etag = head.headers.get("etag") ?? "";
  const again = await open(person, url, {
    headers: { "if-none-match": `W/${etag}` },
  });
  expect(again.status).toBe(304);
  expect(again.headers.get("cache-control")).toBe("private, no-cache");
  expect(gets()).toBe(before);
});

/** `size` bytes in 1 MB chunks, and how many were asked for. */
function chunked(size: number) {
  const state = { sent: 0 };
  const body = new ReadableStream<Uint8Array>(
    {
      pull(out) {
        const next = Math.min(1024 * 1024, size - state.sent);
        if (next === 0) return out.close();
        state.sent += next;
        out.enqueue(new Uint8Array(next).fill(1));
      },
    },
    { highWaterMark: 0 },
  );
  return { body, state };
}

test("exactly 10 MB is stored; one byte more is refused, however its length is declared", async () => {
  const full = await upload(person, chunked(FILE_MAX_BYTES).body, {
    length: String(FILE_MAX_BYTES),
  });
  expect(full.status).toBe(201);
  const { id } = (await full.json()) as Body;
  expect(s3.objects.get(`files/${id}`)?.length).toBe(FILE_MAX_BYTES);

  const objects = s3.objects.size;
  const honest = chunked(FILE_MAX_BYTES + 1);
  expect(
    await refusal(
      await upload(person, honest.body, { length: String(FILE_MAX_BYTES + 1) }),
    ),
  ).toEqual({ status: 413, code: "payload_too_large" });
  expect(honest.state.sent, "refused before a byte is read").toBe(0);

  const lying = await upload(person, chunked(FILE_MAX_BYTES + 1).body, {
    length: String(FILE_MAX_BYTES),
  });
  expect(await refusal(lying)).toEqual({
    status: 422,
    code: "length_mismatch",
  });
  expect(s3.objects.size, "nothing of it is kept").toBe(objects);
});

test.each([
  ["longer than declared", text("hello"), "4", 422, "length_mismatch"],
  ["shorter than declared", text("hello"), "6", 422, "length_mismatch"],
  ["empty", null, "0", 422, "empty_file"],
])(
  "a body %s is refused and nothing kept",
  async (_, body, length, status, code) => {
    const objects = s3.objects.size;
    const res = await upload({ key: bot.key }, body, { length });
    expect(await refusal(res)).toEqual({ status, code });
    expect(s3.objects.size).toBe(objects);
  },
);

test("the body goes to storage as it arrives, not after it was read whole", async () => {
  const sender = chunked(FILE_MAX_BYTES);
  const real = store.put;
  let readFirst = 0;
  const put = vi.spyOn(store, "put").mockImplementation((...args) => {
    readFirst = sender.state.sent;
    return real(...args);
  });
  const res = await upload({ key: bot.key }, sender.body, {
    length: String(FILE_MAX_BYTES),
  });
  expect(res.status).toBe(201);
  // one chunk, which covers what is read ahead to tell the file's type
  expect(readFirst).toBeLessThanOrEqual(1024 * 1024);
  put.mockRestore();
});

test("a sender that goes silent is given up", async () => {
  let stalled = () => {};
  const silent = new Promise<void>((done) => {
    stalled = done;
  });
  let sent = false;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(out) {
        if (!sent) {
          sent = true;
          out.enqueue(new Uint8Array(1));
          return;
        }
        stalled();
        return new Promise<void>(() => {});
      },
    },
    { highWaterMark: 0 },
  );
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const res = upload({ key: bot.key }, body, { length: "5" });
  await silent;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await refusal(await res)).toEqual({
    status: 422,
    code: "upload_incomplete",
  });
});

test("a JPEG with 100 KB of metadata before its size is still an image", async () => {
  // two APP2 segments, as one holds under 64 KB
  const segment = Buffer.alloc(50 * 1024);
  segment.writeUInt16BE(0xffe2, 0);
  segment.writeUInt16BE(segment.length - 2, 2);
  const small = jpegClaiming(4032, 3024);
  const jpeg = Buffer.concat([
    small.subarray(0, 2),
    segment,
    segment,
    small.subarray(2),
  ]);
  // in pieces, as from a socket: a body in one chunk is read ahead whole
  let at = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(out) {
      if (at >= jpeg.length) return out.close();
      out.enqueue(jpeg.subarray(at, at + 16 * 1024));
      at += 16 * 1024;
    },
  });
  const res = await upload(person, body, { length: String(jpeg.length) });
  expect(await res.json()).toMatchObject({
    type: "image/jpeg",
    width: 4032,
    height: 3024,
  });
});

test("a multipart form and a missing name are refused", async () => {
  const form = await upload({ key: bot.key }, PNG, {
    headers: { "content-type": "multipart/form-data; boundary=x" },
  });
  expect(form.status).toBe(415);
  const unnamed = await app.request(`/api/v1/items/${item}/files`, {
    method: "POST",
    headers: { ...authOf({ key: bot.key }), "content-length": "5" },
    body: "hello",
  });
  expect(unnamed.status).toBe(422);
});

test("a comment holds ten files and not eleven", async () => {
  const ids: string[] = [];
  for (let n = 0; n < 11; n++) ids.push((await uploaded(person)).id);
  const before = comments();
  for (const as of [person, { key: bot.key }]) {
    expect((await post(as, { body: "x", fileIds: ids })).status).toBe(422);
  }
  expect(comments()).toBe(before);
  const ten = ids.slice(0, 10);
  const res = await post(person, { body: "ten", fileIds: ten });
  expect(res.status).toBe(201);
  expect(
    ((await res.json()) as Body).comment.files.map((f: Body) => f.id),
  ).toEqual(ten);
});

test("another's file, another item's, one already posted, one that never was, or the same one twice posts nothing at all", async () => {
  const mine = await uploaded(person);
  const theirs = await uploaded({ key: bot.key });
  const second = await newItem();
  const away = await uploaded(person, PNG, { on: second });
  const used = await uploaded(person);
  await post(person, { fileIds: [used.id] });

  const before = comments();
  for (const id of [
    theirs.id,
    away.id,
    used.id,
    "0199f1c2-7d0a-7c3e-9f1b-8a6d4e2c1f07",
  ]) {
    expect(
      await refusal(await post(person, { body: "x", fileIds: [mine.id, id] })),
    ).toEqual({ status: 422, code: "file_not_postable" });
  }
  expect(
    (await post(person, { body: "x", fileIds: [mine.id, mine.id] })).status,
  ).toBe(422);
  expect(comments()).toBe(before);
  // the good one is still there to post
  expect((await post(person, { fileIds: [mine.id] })).status).toBe(201);
});

test("a comment may be files alone, but not nothing, and the event it publishes names them", async () => {
  for (const as of [person, { key: bot.key }]) {
    for (const empty of [{}, { body: "" }, { body: " \n" }]) {
      expect((await post(as, empty)).status).toBe(422);
      expect((await post(as, { ...empty, fileIds: [] })).status).toBe(422);
    }
    const sent = await uploaded(as);
    const res = await post(as, { body: " \n", fileIds: [sent.id] });
    expect(res.status).toBe(201);
    const { id: _, name, size, type } = sent;
    expect(published.at(-1)).toMatchObject({
      action: "comment.created",
      payload: { body: "", files: [{ id: sent.id, name, size, type }] },
    });
  }
});

test("a comment without files carries none, and its event says nothing of files", async () => {
  const res = await post({ key: bot.key }, { body: "plain" });
  expect(((await res.json()) as Body).files).toEqual([]);
  expect(published.at(-1)?.payload).not.toHaveProperty("files");
  const entry = await post(person, { body: "plain" });
  expect(((await entry.json()) as Body).comment).not.toHaveProperty("files");
});

test("a retried post answers the first comment with its files and posts nothing twice", async () => {
  for (const as of [person, { key: bot.key }]) {
    const sent = await uploaded(as);
    const again = { "idempotency-key": `files-${sent.id}` };
    const first = await post(as, { fileIds: [sent.id] }, item, again);
    const before = comments();
    const retry = await post(as, { fileIds: [sent.id] }, item, again);
    expect(retry.status).toBe(201);
    expect(await retry.json()).toEqual(await first.json());
    expect(comments()).toBe(before);
    expect((await post(as, { body: "other" }, item, again)).status).toBe(422);
  }
});

test("the same key and text with other files is refused, not answered as a retry", async () => {
  const first = await uploaded(person);
  const second = await uploaded(person);
  const key = { "idempotency-key": `swap-${first.id}` };
  const send = (id: string) =>
    post(person, { body: "x", fileIds: [id] }, item, key);
  expect((await send(first.id)).status).toBe(201);
  expect(await refusal(await send(second.id))).toEqual({
    status: 422,
    code: "idempotency_key_reused",
  });
});

test("with storage down an upload is a 503 that keeps nothing postable, an open is a 503, and text still posts", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const { url } = await posted();
  s3.fail("PUT", 503);
  s3.fail("GET", "cut");
  expect(await refusal(await upload(person, PNG))).toEqual({
    status: 503,
    code: "storage_down",
  });
  const left = db.select().from(file).all().at(-1);
  expect(left).toMatchObject({ state: "deleting" });
  expect((await post(person, { body: "x", fileIds: [left?.id] })).status).toBe(
    422,
  );
  const res = await open(person, url);
  expect(await refusal(res)).toEqual({ status: 503, code: "storage_down" });
  expect(res.headers.get("content-disposition")).toBeNull();
  expect((await post(person, { body: "still here" })).status).toBe(201);
  log.mockRestore();
});

test("bytes storage lost, or holds another length of, are a 404 and a line in the log", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const sent = await posted();
  s3.objects.set(`files/${sent.id}`, Buffer.from("short"));
  expect((await open(person, sent.url)).status).toBe(404);
  s3.objects.delete(`files/${sent.id}`);
  expect((await open(person, sent.url)).status).toBe(404);
  expect(log).toHaveBeenCalledTimes(2);
  log.mockRestore();
});

test("an uploader may have fifty files waiting, and posting one frees its place", async () => {
  const hoarder = { key: createBot(db, "hoarder").key };
  const ids: string[] = [];
  for (let n = 0; n < 50; n++) ids.push((await uploaded(hoarder)).id);
  // one still on its way takes a place too
  db.update(file)
    .set({ state: "uploading" })
    .where(eq(file.id, ids[0] as string))
    .run();
  expect(await refusal(await upload(hoarder, PNG))).toEqual({
    status: 409,
    code: "too_many_unposted_files",
  });
  await post(hoarder, { fileIds: ids.slice(1, 2) });
  expect((await upload(hoarder, PNG)).status).toBe(201);
});

test("the email on an ended issue quotes the newest comment that has text, not one of files alone", async () => {
  const filer = createBot(db, "filer");
  const email = "files.reader@example.com";
  inviteEmail(email, [project.id]);
  await signInWithEmail(email);
  setBotHandler(db, filer.actor.id, email);
  const filed = (await (
    await request("POST", "/api/v1/items", {
      key: filer.key,
      json: {
        type: "issue",
        product: project.key,
        title: "mail",
        filed_for: "handler",
      },
    })
  ).json()) as Body;
  const as = { key: bot.key };
  const said = (await (
    await post(as, { body: "Fixed in the list." }, filed.key)
  ).json()) as Body;
  const sent = await uploaded(as, PNG, { on: filed.key });
  await post(as, { fileIds: [sent.id] }, filed.key);
  const done = await request("PATCH", `/api/v1/items/${filed.key}`, {
    json: { status: "done" },
  });
  expect(done.status).toBe(200);
  expect(
    db
      .select()
      .from(issueEndMail)
      .where(eq(issueEndMail.issueId, filed.id))
      .get()?.commentId,
  ).toBe(said.id);
});

test("over MCP a bot attaches a file, posts it, and reads an image as an image and text as text", async () => {
  const client = await mcp.connect(bot.key);
  const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
  const image = await mcp.call(client, "attach_file", {
    item,
    name: "empty-day.png",
    data: b64(PNG),
  });
  const log = await mcp.call(client, "attach_file", {
    item,
    name: "run.log",
    data: `data:text/plain;base64,${b64(text("line één\n"))}`,
  });
  const zip = await mcp.call(client, "attach_file", {
    item,
    name: "x.zip",
    data: b64(new Uint8Array([0x50, 0x4b, 3, 4, 0, 0xff])),
  });
  const created = await mcp.call(client, "add_comment", {
    item,
    fileIds: [image.id, log.id, zip.id],
  });
  expect(created).toMatchObject({ body: "", files: [image, log, zip] });
  expect(
    (await mcp.call(client, "list_comments", { item, order: "newest" }))
      .items[0].files,
  ).toEqual([image, log, zip]);

  const read = async (id: string) =>
    (await client.callTool({ name: "get_file", arguments: { id } }))
      .content as Body[];
  const shown = await read(image.id);
  expect(JSON.parse(shown[0].text)).toEqual(image);
  expect(shown[1]).toEqual({
    type: "image",
    data: b64(PNG),
    mimeType: "image/png",
  });
  expect((await read(log.id))[1]).toEqual({ type: "text", text: "line één\n" });
  const elsewhereToFetch = await read(zip.id);
  expect(elsewhereToFetch).toHaveLength(1);
  expect(JSON.parse(elsewhereToFetch[0].text).fetch).toContain(
    `GET ${zip.url}`,
  );

  const stranger = await mcp.connect(elsewhere.key);
  expect(await mcp.callError(stranger, "get_file", { id: image.id })).toMatch(
    /^not_found: /,
  );
});

/** What one POST of `get_file` calls answers for each id: "image" or "text", why it is a link, or the tool's error. */
async function getFiles(
  ids: string[],
  { also = [], signal }: { also?: object[]; signal?: AbortSignal } = {},
): Promise<string[]> {
  const calls = ids.map((id, n) => ({
    jsonrpc: "2.0",
    id: n + 1,
    method: "tools/call",
    params: { name: "get_file", arguments: { id } },
  }));
  const res = await app.request("/mcp", {
    method: "POST",
    headers: {
      ...authOf({ key: bot.key }),
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify([...calls, ...also]),
    ...(signal && { signal }),
  });
  if (res.status !== 200) return [];
  // the SDK answers a batch of one call without its array
  return [(await res.json()) as Body].flat().map(({ result }) => {
    const [facts, shown] = result.content;
    if (shown) return shown.type;
    if (result.isError) return facts.text;
    const { url, fetch } = JSON.parse(facts.text);
    expect(fetch).toContain(`GET ${url}`);
    return /too large|busy/.exec(fetch)?.[0] ?? fetch;
  });
}
/** A PNG of `megabytes`. */
const pngOf = (megabytes: number) =>
  Buffer.concat([PNG, Buffer.alloc(megabytes * 1024 * 1024)]);

test("get_file answers four of the largest images at once and a link for the rest, then images again", async () => {
  const { id } = await uploaded({ key: bot.key }, pngOf(3.5));
  const six = Array.from({ length: 6 }, () => id);
  const some = ["image", "image", "image", "image", "busy", "busy"];
  expect(await getFiles(six)).toEqual(some);
  // no more and no fewer: what the first took came back once
  expect(await getFiles(six)).toEqual(some);

  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  s3.fail("GET", 503);
  expect((await getFiles(six)).slice(0, 4)).toEqual(
    Array(4).fill(expect.stringMatching(/^storage_down: /)),
  );
  s3.fail("GET", null);
  log.mockRestore();
  expect(await getFiles(six)).toEqual(some);

  const small = await uploaded({ key: bot.key }, pngOf(1));
  expect(await getFiles(Array(10).fill(small.id))).toEqual(
    Array(10).fill("image"),
  );
});

test("a POST whose caller hangs up gives back what get_file held for it", async () => {
  const { id } = await uploaded({ key: bot.key }, pngOf(3.5));
  const { id: small } = await uploaded({ key: bot.key }, pngOf(1));
  const leaving = new AbortController();
  // calls cancelled in their own batch are never answered; the small ones leave
  // no room for a large image even if a poll below held one when these began
  const hung = getFiles([id, id, id, id, small, small, small, small], {
    also: [1, 2, 3, 4, 5, 6, 7, 8].map((requestId) => ({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId },
    })),
    signal: leaving.signal,
  });
  await vi.waitFor(async () => expect(await getFiles([id])).toEqual(["busy"]));
  leaving.abort();
  await hung;
  expect(await getFiles([id])).toEqual(["image"]);
});

test.each([
  [8000, 8000, "image"],
  [8001, 10, "too large"],
  [10, 8001, "too large"],
])(
  "get_file answers an image of %i x %i pixels as: %s",
  async (width, height, answer) => {
    const { id } = await uploaded({ key: bot.key }, pngClaiming(width, height));
    expect(await getFiles([id])).toEqual([answer]);
  },
);

const textOf = (size: number) => Buffer.alloc(size, "a");
const imageOf = (size: number) =>
  Buffer.concat([PNG, Buffer.alloc(size - PNG.length)]);

test.each([
  ["a text file of 64 KB", textOf(64 * 1024), "text"],
  [
    "a text file a byte over 64 KB",
    textOf(64 * 1024 + 1),
    expect.stringContaining("it is not a small text file"),
  ],
  ["an image of 3.75 MB", imageOf(3.75 * 1024 * 1024), "image"],
  [
    "an image a byte over 3.75 MB",
    imageOf(3.75 * 1024 * 1024 + 1),
    "too large",
  ],
])("get_file shows or links %s", async (_, bytes, answer) => {
  const { id } = await uploaded({ key: bot.key }, bytes);
  expect(await getFiles([id])).toEqual([answer]);
});

test("attach_file takes 256 KB and says where a larger file goes; broken base64 is refused", async () => {
  const client = await mcp.connect(bot.key);
  const attach = (data: string) => ({ item, name: "a.bin", data });
  const zeros = (size: number) => Buffer.alloc(size).toString("base64");
  const fits = await mcp.call(client, "attach_file", attach(zeros(262144)));
  expect(fits.size).toBe(262144);
  for (const size of [262145, 262144 * 3]) {
    expect(
      await mcp.callError(client, "attach_file", attach(zeros(size))),
    ).toMatch(/^payload_too_large: .*POST \/api\/v1\/items\/\{key\}\/files/);
  }
  expect(
    await mcp.callError(client, "attach_file", attach("not*base64")),
  ).toMatch(/^validation_failed: .*base64/);
});
