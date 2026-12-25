import { eq } from "drizzle-orm";
import { afterAll, beforeEach, expect, test, vi } from "vitest";
import { startFakeS3 } from "../../../scripts/fake-s3.js";
import { file } from "../db/schema.js";
import { DELETE_RETRY_MS, UNPOSTED_FILE_MS } from "../service/files.js";
import { setupTestApp } from "../test-app.js";
import { PNG } from "../test-images.js";
import { createFileStore } from "./store.js";
import { createFileWorker } from "./worker.js";

const s3 = await startFakeS3();
afterAll(() => s3.close());
const store = createFileStore({ ...s3.storage, fetch: s3.fetch });
const { app, db, bot, request, addProject } = setupTestApp({
  fileStore: store,
});
const project = addProject("Cleanup");
const { key: item } = (await (
  await request("POST", "/api/v1/items", {
    json: { type: "issue", product: project.key, title: "t" },
  })
).json()) as { key: string };

beforeEach(() => {
  db.delete(file).run();
  s3.objects.clear();
  s3.fail("DELETE", null);
  s3.fail("PUT", null);
});

const upload = () =>
  app.request(`/api/v1/items/${item}/files?name=a.png`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${bot.key}`,
      "content-length": String(PNG.length),
    },
    body: PNG,
  });
const uploaded = async () => {
  const { id } = (await (await upload()).json()) as { id: string };
  return id;
};
const kept = () => ({
  rows: db
    .select({ id: file.id })
    .from(file)
    .all()
    .map((f) => f.id)
    .sort(),
  objects: [...s3.objects.keys()].map((name) => name.split("/")[1]).sort(),
});
const after = (ms: number) =>
  createFileWorker({ db, store, now: () => Date.now() + ms });

test("an unposted file goes with its bytes after 24 hours, not before, and a posted one stays", async () => {
  const unposted = await uploaded();
  const posted = await uploaded();
  await request("POST", `/api/v1/items/${item}/comments`, {
    json: { fileIds: [posted] },
  });
  await after(UNPOSTED_FILE_MS - 60_000).tick();
  const both = [unposted, posted].sort();
  expect(kept()).toEqual({ rows: both, objects: both });
  await after(UNPOSTED_FILE_MS + 60_000).tick();
  expect(kept()).toEqual({ rows: [posted], objects: [posted] });
});

test("a failed delete keeps the file on record, out of reach, and is tried again, also by a restarted server", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const id = await uploaded();
  s3.fail("DELETE", 500);
  const due = UNPOSTED_FILE_MS + 60_000;
  await after(due).tick();
  expect(log).toHaveBeenCalled();
  expect(kept()).toEqual({ rows: [id], objects: [id] });
  const post = await request("POST", `/api/v1/items/${item}/comments`, {
    json: { fileIds: [id] },
  });
  expect(post.status).toBe(422);
  expect((await request("GET", `/api/files/${id}`)).status).toBe(404);

  s3.fail("DELETE", null);
  // not before its next turn
  await after(due + DELETE_RETRY_MS - 60_000).tick();
  expect(kept().rows).toEqual([id]);
  // start() runs a pass at once, for what came due while the server was down
  const restarted = after(due + DELETE_RETRY_MS + 60_000);
  restarted.start();
  await vi.waitFor(() => expect(kept()).toEqual({ rows: [], objects: [] }));
  await restarted.stop();
  log.mockRestore();
});

test("a started worker goes on deleting what comes due later", async () => {
  await uploaded();
  let ahead = 0;
  const worker = createFileWorker({
    db,
    store,
    now: () => Date.now() + ahead,
    pollMs: 20,
  });
  // nothing is due yet, so only a later pass can delete it
  worker.start();
  ahead = UNPOSTED_FILE_MS + 60_000;
  await vi.waitFor(() => expect(kept()).toEqual({ rows: [], objects: [] }));
  await worker.stop();
});

test("what a failed upload, or one its server never finished, left in storage is deleted", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  s3.fail("PUT", 503);
  expect((await upload()).status).toBe(503);
  const [failed] = kept().rows;
  s3.fail("PUT", null);
  const stuck = await uploaded();
  db.update(file)
    .set({ state: "uploading", deleteAt: new Date(Date.now() + 60_000) })
    .where(eq(file.id, stuck))
    .run();
  // storage saved it after all, without saying so
  s3.objects.set(`files/${failed}`, Buffer.from(PNG));
  await after(60 * 60_000).tick();
  expect(kept()).toEqual({ rows: [], objects: [] });
  log.mockRestore();
});

test("stopping gives up a delete storage never answers, and the file stays on record", async () => {
  const id = await uploaded();
  s3.fail("DELETE", "silent");
  const worker = after(UNPOSTED_FILE_MS + 60_000);
  void worker.tick();
  await vi.waitFor(() => expect(s3.calls.at(-1)?.method).toBe("DELETE"));
  await worker.stop();
  expect(kept().rows).toEqual([id]);
});
