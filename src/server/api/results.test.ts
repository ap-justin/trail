import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { idempotencyKey } from "../db/schema.js";
import { storeResult } from "../service/idempotency.js";
import { projectKey, setupTestApp } from "../test-app.js";
import { buildEnvelope } from "../webhooks/payload.js";

const { bot, db, request, published } = setupTestApp();

// biome-ignore lint/suspicious/noExplicitAny: loose response bodies for field reads
type Body = Record<string, any>;

async function api(
  method: string,
  path: string,
  json?: unknown,
  status = method === "POST" ? 201 : 200,
) {
  const res = await request(method, `/api/v1${path}`, { json });
  const body = (await res.json()) as Body;
  expect(res.status, JSON.stringify(body)).toBe(status);
  return body;
}

/** A new item in a product of its own. */
async function newItem(type: "todo" | "note" = "todo") {
  const product = await api("POST", "/products", {
    key: projectKey(),
    name: "results",
  });
  return api("POST", "/items", { type, product: product.key, title: "Ship" });
}

/** The payloads of the item's own changes, oldest first. */
function changesOf(item: Body) {
  return published
    .filter((e) => e.action === "issue.updated" && e.subjectId === item.id)
    .map((e) => e.payload);
}

test("a result sent as the item ends is trimmed, corrected alone, and cleared by null or a later ending, each change recorded", async () => {
  const todo = await newItem();
  const patch = (json: Body) => api("PATCH", `/items/${todo.key}`, json);
  expect(todo.result).toBeNull();

  const ended = await patch({ status: "done", result: "  Shipped in 2.1\n" });
  expect(ended).toMatchObject({ status: "done", result: "Shipped in 2.1" });
  expect((await patch({ status: "done", title: "Shipped" })).result).toBe(
    "Shipped in 2.1",
  );
  expect((await patch({ status: "canceled" })).result).toBeNull();
  expect((await patch({ result: "Dropped\nfor 2.2" })).result).toBe(
    "Dropped\nfor 2.2",
  );
  expect((await api("GET", `/items/${todo.key}`)).result).toBe(
    "Dropped\nfor 2.2",
  );
  expect((await patch({ result: null })).result).toBeNull();

  expect(changesOf(todo)).toEqual([
    expect.objectContaining({
      status: { from: "open", to: "done" },
      result: { from: null, to: "Shipped in 2.1" },
    }),
    // a result kept is no change
    { title: { from: "Ship", to: "Shipped" } },
    {
      status: { from: "done", to: "canceled" },
      result: { from: "Shipped in 2.1", to: null },
    },
    { result: { from: null, to: "Dropped\nfor 2.2" } },
    { result: { from: "Dropped\nfor 2.2", to: null } },
  ]);
});

test.each([
  ["reopened", { status: "in_progress" }],
  ["made a note", { type: "note" }],
])("an ended item %s loses its result in the same write", async (_, change) => {
  const todo = await newItem();
  await api("PATCH", `/items/${todo.key}`, { status: "done", result: "Live" });
  expect((await api("PATCH", `/items/${todo.key}`, change)).result).toBeNull();
  expect(changesOf(todo).at(-1)).toMatchObject({
    result: { from: "Live", to: null },
  });
});

test("an import that changes an ended item's status clears its result, and one that changes something else keeps it", async () => {
  const run = (status: string, title: string) =>
    api(
      "POST",
      "/import",
      {
        externalRef: "P-RESULT",
        key: "IRS",
        name: "Imported results",
        issues: [
          {
            externalRef: "lin-result",
            title,
            status,
            createdAt: "2026-01-02T03:04:05.000Z",
          },
        ],
      },
      200,
    );
  await run("Done", "Carry over");
  await api("PATCH", "/items/IRS-1", { result: "Moved over" });
  await run("Done", "Carry it over");
  expect(await api("GET", "/items/IRS-1")).toMatchObject({
    title: "Carry it over",
    result: "Moved over",
  });
  await run("Canceled", "Carry it over");
  expect((await api("GET", "/items/IRS-1")).result).toBeNull();
});

test("an open item, a reopening one and a note refuse a result, saying what to send, and stay as they were", async () => {
  const todo = await newItem();
  const note = await newItem("note");
  const refused = async (key: string, json: Body) =>
    (await api("PATCH", `/items/${key}`, json, 422)).error.message;
  const instead =
    "and only a done or canceled item has a result: send status done or canceled with result, or post it with add_comment";
  expect(await refused(todo.key, { result: "Live", title: "New" })).toBe(
    `${todo.key} is open, ${instead}`,
  );
  expect(await refused(note.key, { result: "Live" })).toBe(
    `${note.key} is a note, and a note never ends, so it has no result: leave result out, and put the text in the note's description`,
  );
  await api("PATCH", `/items/${todo.key}`, { status: "done", result: "Live" });
  expect(await refused(todo.key, { status: "open", result: "Again" })).toBe(
    `${todo.key} becomes open, ${instead}`,
  );
  expect(await api("GET", `/items/${todo.key}`)).toMatchObject({
    title: "Ship",
    status: "done",
    result: "Live",
  });
});

test("a result is 1 to 500 characters once trimmed", async () => {
  const todo = await newItem();
  const end = (result: string, status: number) =>
    api("PATCH", `/items/${todo.key}`, { status: "done", result }, status);
  await end(" \n ", 422);
  await end("x".repeat(501), 422);
  expect((await api("GET", `/items/${todo.key}`)).status).toBe("open");
  expect((await end(` ${"x".repeat(500)} `, 200)).result).toBe("x".repeat(500));
});

test.each(["todo", "note"] as const)(
  "a null result on an open %s is taken and changes nothing",
  async (type) => {
    const item = await newItem(type);
    const after = await api("PATCH", `/items/${item.key}`, { result: null });
    expect(after.result).toBeNull();
    expect(changesOf(item)).toEqual([]);
  },
);

test("an item's webhook carries its result, null before it has one", async () => {
  const todo = await newItem();
  const subjectAfter = async (json: Body) => {
    await api("PATCH", `/items/${todo.key}`, json);
    const event = published.at(-1);
    if (!event) throw new Error("no event");
    return (buildEnvelope(db, event, "https://trail.example").data as Body)
      .subject;
  };
  expect((await subjectAfter({ title: "Ship it" })).result).toBeNull();
  expect((await subjectAfter({ status: "done", result: "Live" })).result).toBe(
    "Live",
  );
});

test("an update retried under its key answers its result, and the key is refused for another one", async () => {
  const todo = await newItem();
  const end = (result: string) =>
    request("PATCH", `/api/v1/items/${todo.key}`, {
      headers: { "Idempotency-Key": "end once" },
      json: { status: "done", result },
    });
  const first = await (await end("Live")).json();
  expect(first).toMatchObject({ status: "done", result: "Live" });
  expect(await (await end("Live")).json()).toEqual(first);
  expect((await end("Not live")).status).toBe(422);
  expect((await api("GET", `/items/${todo.key}`)).result).toBe("Live");
});

test("an update stored before items had results replays with result null", async () => {
  const todo = await newItem();
  const end = (key: string) =>
    request("PATCH", `/api/v1/items/${todo.key}`, {
      headers: { "Idempotency-Key": key },
      json: { status: "done" },
    });
  await end("with results");
  const stored = db
    .select()
    .from(idempotencyKey)
    .where(eq(idempotencyKey.key, "with results"))
    .get();
  if (!stored) throw new Error("the update stored no answer");
  const { result, ...item } = stored.response as Body;
  expect(result).toBeNull();
  // the request and the answer as they were stored before migration 0034
  db.transaction((tx) =>
    storeResult(
      tx,
      bot.actor.id,
      {
        key: "before results",
        scope: "issue.update",
        request: { issueId: todo.id, status: "done" },
      },
      item,
    ),
  );
  // a run instead of a replay would answer the title and the result it has now
  await api("PATCH", `/items/${todo.key}`, { title: "Later", result: "Live" });
  const replay = await end("before results");
  expect(replay.status).toBe(200);
  expect(await replay.json()).toMatchObject({ title: "Ship", result: null });
});
