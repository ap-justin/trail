import { beforeAll, expect, test } from "vitest";
import { atFakeTimeAsync, projectKey, setupTestApp } from "../test-app.js";

const { bot, request } = setupTestApp();

let issueId = "";
beforeAll(async () => {
  const project = await request("POST", "/api/v1/products", {
    json: { key: projectKey(), name: "comments" },
  });
  const { id: projectId } = (await project.json()) as { id: string };
  const issue = await request("POST", "/api/v1/items", {
    json: { type: "todo", product: projectId, title: "talk about it" },
  });
  issueId = ((await issue.json()) as { id: string }).id;
});

test("POST /items/:key/comments adds a comment as the bot and returns 201", async () => {
  const res = await request("POST", `/api/v1/items/${issueId}/comments`, {
    json: { body: "  looks good\n" },
  });
  expect(res.status).toBe(201);
  expect(await res.json()).toEqual({
    id: expect.any(String),
    issueId,
    files: [],
    authorId: bot.actor.id,
    body: "  looks good\n",
    externalRef: null,
    sourceAuthor: null,
    createdAt: expect.any(String),
  });
});

test("POST /items/:key/comments on an unknown issue is a 404", async () => {
  const res = await request("POST", "/api/v1/items/nope/comments", {
    json: { body: "hello?" },
  });
  expect(res.status).toBe(404);
  expect(await res.json()).toEqual({
    error: {
      code: "not_found",
      message:
        "no item nope: pass the key (like TRL-12), the id or the source key (the key it had in the system it was imported from, like ABC-187) of an item this key reaches; list_items (GET /api/v1/items) finds them",
    },
  });
});

test("POST /items/:key/comments with a blank body is a 422", async () => {
  for (const body of ["", "   "]) {
    const res = await request("POST", `/api/v1/items/${issueId}/comments`, {
      json: { body },
    });
    expect(res.status).toBe(422);
  }
});

test("GET /items/:key/comments lists the thread oldest first, paged", async () => {
  const { id: projectId } = (await (
    await request("POST", "/api/v1/products", {
      json: { key: projectKey(), name: "thread" },
    })
  ).json()) as { id: string };
  const { id: threadId } = (await (
    await request("POST", "/api/v1/items", {
      json: { type: "todo", product: projectId, title: "thread" },
    })
  ).json()) as { id: string };
  await atFakeTimeAsync(
    ["first", "second", "third"].map(
      (body) => () =>
        request("POST", `/api/v1/items/${threadId}/comments`, {
          json: { body },
        }),
    ),
  );
  const first = await request(
    "GET",
    `/api/v1/items/${threadId}/comments?limit=2`,
  );
  expect(first.status).toBe(200);
  const page = (await first.json()) as {
    items: { body: string }[];
    nextCursor: string;
  };
  expect(page.items.map((c) => c.body)).toEqual(["first", "second"]);
  const rest = await request(
    "GET",
    `/api/v1/items/${threadId}/comments?limit=2&cursor=${page.nextCursor}`,
  );
  expect(await rest.json()).toMatchObject({
    items: [{ body: "third" }],
    nextCursor: null,
  });
});

test("GET /items/:key/comments with order newest starts from the last comment and pages back; a cursor holds only for the order it came from", async () => {
  const product = await request("POST", "/api/v1/products", {
    json: { key: projectKey(), name: "turned" },
  });
  const { key: productKey } = (await product.json()) as { key: string };
  const item = await request("POST", "/api/v1/items", {
    json: { type: "todo", product: productKey, title: "turned" },
  });
  const { key } = (await item.json()) as { key: string };
  await atFakeTimeAsync(
    ["first", "second", "third"].map(
      (body) => () =>
        request("POST", `/api/v1/items/${key}/comments`, { json: { body } }),
    ),
  );
  const read = async (query: string) => {
    const res = await request("GET", `/api/v1/items/${key}/comments?${query}`);
    // biome-ignore lint/suspicious/noExplicitAny: loose response bodies for field reads
    return (await res.json()) as any;
  };
  const latest = await read("order=newest&limit=2");
  expect(latest.items.map((c: { body: string }) => c.body)).toEqual([
    "third",
    "second",
  ]);
  const earlier = await read(
    `order=newest&limit=2&cursor=${latest.nextCursor}`,
  );
  expect(earlier).toMatchObject({
    items: [{ body: "first" }],
    nextCursor: null,
  });

  expect((await read(`cursor=${latest.nextCursor}`)).error).toEqual({
    code: "validation_failed",
    message:
      "cursor was issued for a list with order newest, and this is a list without query or order newest: repeat the arguments the cursor came from, or drop it to start over",
  });
});

test("GET /items/:key/comments resumes from a cursor issued before order existed", async () => {
  const product = await request("POST", "/api/v1/products", {
    json: { key: projectKey(), name: "old cursor" },
  });
  const { key: productKey } = (await product.json()) as { key: string };
  const item = await request("POST", "/api/v1/items", {
    json: { type: "todo", product: productKey, title: "old cursor" },
  });
  const { key } = (await item.json()) as { key: string };
  const [first] = await atFakeTimeAsync(
    ["first", "second"].map(
      (body) => () =>
        request("POST", `/api/v1/items/${key}/comments`, { json: { body } }),
    ),
  );
  if (!first) throw new Error("no first comment");
  const { id, createdAt } = (await first.json()) as {
    id: string;
    createdAt: string;
  };
  // the cursor's stored form then: the last row's time and id
  const cursor = Buffer.from(
    JSON.stringify([Date.parse(createdAt), id]),
  ).toString("base64url");
  const res = await request(
    "GET",
    `/api/v1/items/${key}/comments?cursor=${cursor}`,
  );
  expect(await res.json()).toMatchObject({
    items: [{ body: "second" }],
    nextCursor: null,
  });
});

test("GET /items/:key/comments on an issue with none is one empty page", async () => {
  const { product: projectId } = (await (
    await request("GET", `/api/v1/items/${issueId}`)
  ).json()) as { product: string };
  const quiet = (await (
    await request("POST", "/api/v1/items", {
      json: { type: "todo", product: projectId, title: "quiet" },
    })
  ).json()) as { id: string };
  const res = await request("GET", `/api/v1/items/${quiet.id}/comments`);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ items: [], nextCursor: null });
});

test("GET /items/:key/comments on an unknown issue is a 404", async () => {
  expect((await request("GET", "/api/v1/items/nope/comments")).status).toBe(
    404,
  );
});
