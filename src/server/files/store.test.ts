import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { startFakeS3 } from "../../../scripts/fake-s3.js";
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
