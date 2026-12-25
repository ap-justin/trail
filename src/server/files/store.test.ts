import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { FAKE_BUCKET, startFakeS3 } from "../../../scripts/fake-s3.js";
import { type ByteStream, createFileStore } from "./store.js";

let s3: Awaited<ReturnType<typeof startFakeS3>>;
beforeAll(async () => {
  s3 = await startFakeS3();
});
afterAll(() => s3.close());
afterEach(() => {
  for (const method of ["PUT", "GET", "DELETE"] as const) s3.fail(method, null);
});

const store = () =>
  createFileStore({ ...s3.storage, fetch: s3.fetch, silenceMs: 200 });
const streamOf = (text: string) => new Blob([text]).stream() as ByteStream;
/** A store whose bucket answers as `answer` does. */
const storeAnswering = (answer: () => Promise<Response>) =>
  createFileStore({ ...s3.storage, fetch: answer as typeof fetch });
/** Lets everything already settled run its course. */
const settled = () => new Promise<void>((done) => setImmediate(done));

/** An answer of 5 bytes that sends 2 and then nothing, and whether it was closed. */
function halfSent() {
  const state = { closed: false };
  const body = new ReadableStream({
    start: (out) => out.enqueue(new TextEncoder().encode("he")),
    cancel: () => {
      state.closed = true;
    },
  });
  const res = new Response(body, { headers: { "content-length": "5" } });
  return { res, state };
}

test("bytes go in and come out by signed requests to the bucket's own host", async () => {
  await store().put("files/one", streamOf("hello"), 5);
  expect(s3.objects.get("files/one")?.toString()).toBe("hello");
  const found = await store().get("files/one");
  expect(found?.size).toBe(5);
  expect(await new Response(found?.body).text()).toBe("hello");
  await store().delete("files/one");
  expect(await store().get("files/one")).toBeNull();
  // deleting what is already gone is no failure
  await store().delete("files/one");
  expect(s3.refusals).toEqual([]);
});

test.each([500, "cut", "silent"] as const)(
  "storage failing with %s is a clear error, soon",
  async (failure) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    s3.fail("PUT", failure);
    s3.fail("GET", failure);
    s3.fail("DELETE", failure);
    const down = { code: "storage_down" };
    await expect(
      store().put("files/two", streamOf("hello"), 5),
    ).rejects.toMatchObject(down);
    await expect(store().get("files/two")).rejects.toMatchObject(down);
    await expect(store().delete("files/two")).rejects.toMatchObject(down);
    expect(s3.objects.has("files/two")).toBe(false);
    expect(log).toHaveBeenCalledTimes(3);
    log.mockRestore();
  },
);

const address = `${FAKE_BUCKET}.storage.example`;
test.each([
  [
    "a name that doesn't resolve",
    new TypeError("fetch failed", {
      cause: Object.assign(new Error(`getaddrinfo ENOTFOUND ${address}`), {
        code: "ENOTFOUND",
      }),
    }),
    "ENOTFOUND",
  ],
  [
    "a key that can't be sent",
    new TypeError("invalid header value: Credential=fake-key-id/2026"),
    "TypeError",
  ],
])(
  "the log says why %s failed, and not the address or the key",
  async (_, error, reason) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      storeAnswering(() => Promise.reject(error)).get("files/two"),
    ).rejects.toMatchObject({ code: "storage_down" });
    expect(log.mock.calls).toEqual([["file storage: get failed:", reason]]);
    log.mockRestore();
  },
);

test.each([
  [500, "500 InternalError"],
  ["silent", "no answer in 200 ms"],
] as const)(
  "the log says what storage answered, or that it didn't: %s",
  async (failure, reason) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    s3.fail("GET", failure);
    await expect(store().get("files/two")).rejects.toMatchObject({
      code: "storage_down",
    });
    expect(log.mock.calls).toEqual([["file storage: get failed:", reason]]);
    log.mockRestore();
  },
);

test("a reader who stops mid-download closes it, with nothing in the log", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const { res, state } = halfSent();
  const found = await storeAnswering(async () => res).get("files/six");
  const reader = (found?.body as ByteStream).getReader();
  await reader.read();
  const waiting = reader.read();
  await reader.cancel();
  await waiting;
  await settled();
  expect(state.closed).toBe(true);
  expect(log).not.toHaveBeenCalled();
  log.mockRestore();
});

test("a signal that aborts mid-download closes it and ends the bytes in an error, with nothing in the log", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const { res, state } = halfSent();
  const leaving = new AbortController();
  const found = await storeAnswering(async () => res).get(
    "files/seven",
    leaving.signal,
  );
  const whole = expect(new Response(found?.body).text()).rejects.toMatchObject({
    code: "storage_down",
  });
  await settled();
  leaving.abort();
  await whole;
  expect(state.closed).toBe(true);
  expect(log).not.toHaveBeenCalled();
  log.mockRestore();
});

test("a download whose reader leaves before taking it is closed", async () => {
  const { res, state } = halfSent();
  const leaving = new AbortController();
  await storeAnswering(async () => res).get("files/eight", leaving.signal);
  expect(state.closed).toBe(false);
  leaving.abort();
  expect(state.closed).toBe(true);
});

test("a stream goes out with its length, where the bucket would refuse one sent in chunks", async () => {
  const chunked: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    headers.delete("content-length");
    return s3.fetch(input, {
      ...init,
      headers: Object.fromEntries(headers),
    });
  };
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  await expect(
    createFileStore({ ...s3.storage, fetch: chunked }).put(
      "files/chunked",
      streamOf("hello"),
      5,
    ),
  ).rejects.toMatchObject({ code: "storage_down" });
  log.mockRestore();
  expect(s3.refusals.splice(0)).toEqual(["MissingContentLength"]);

  await store().put("files/whole", streamOf("hello"), 5);
  expect(s3.refusals).toEqual([]);
});

test("a body that breaks off is its own error, not storage's, and stores nothing", async () => {
  const broken: ByteStream = new ReadableStream({
    pull(out) {
      out.enqueue(new TextEncoder().encode("hel"));
      out.error(new Error("the sender left"));
    },
  });
  await expect(store().put("files/three", broken, 5)).rejects.toThrow(
    "the sender left",
  );
  expect(s3.objects.has("files/three")).toBe(false);
});

test("a sender slower than storage's own limit is waited for", async () => {
  let sent = 0;
  const slow: ByteStream = new ReadableStream({
    async pull(out) {
      await new Promise((done) => setTimeout(done, 300));
      if (sent++ === 1) return out.close();
      out.enqueue(new TextEncoder().encode("hello"));
    },
  });
  await store().put("files/four", slow, 5);
  expect(s3.objects.get("files/four")?.toString()).toBe("hello");
});
