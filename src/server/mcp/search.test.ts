import { expect, test } from "vitest";
import { atFakeTimeAsync, projectKey, setupTestApp } from "../test-app.js";
import { mcpClients } from "./test-client.js";

const { app, bot, request } = setupTestApp();
const { connect, call } = mcpClients(app);

test("search answers the same over MCP and REST, a page at a time", async () => {
  const client = await connect(bot.key);
  const product = projectKey();
  await call(client, "create_product", { key: product, name: "search" });
  // equal matches come newest first
  await atFakeTimeAsync(
    ["Ferry one", "Ferry two"].map(
      (title) => () => call(client, "add_todo", { product, title }),
    ),
  );
  const found = await call(client, "search", {
    query: "ferries",
    product,
    limit: 1,
  });
  expect(found).toEqual({
    items: [
      {
        key: `${product}-2`,
        title: "Ferry two",
        type: "todo",
        status: "open",
        passages: [
          {
            part: "title",
            quote: "Ferry two",
            by: expect.any(String),
            at: expect.stringMatching(/^\d{4}-.*Z$/),
            commentId: null,
          },
        ],
      },
    ],
    nextCursor: expect.any(String),
    total: 2,
  });
  const rest = async (params: Record<string, string>) => {
    const res = await request(
      "GET",
      `/api/v1/search?${new URLSearchParams({ query: "ferries", product, limit: "1", ...params })}`,
    );
    return res.json();
  };
  expect(await rest({})).toEqual(found);
  expect(await rest({ cursor: found.nextCursor })).toMatchObject({
    items: [{ key: `${product}-1` }],
    nextCursor: null,
  });
});

test("list_items points to search only when a query found nothing", async () => {
  const client = await connect(bot.key);
  const product = projectKey();
  await call(client, "create_product", { key: product, name: "hint" });
  await call(client, "add_todo", { product, title: "Harbour" });
  expect(
    await call(client, "list_items", { product, query: "Harbour" }),
  ).not.toHaveProperty("hint");
  const empty = await call(client, "list_items", { query: "no such title" });
  expect(empty.hint).toMatch(/search also reads descriptions/);
  expect(await call(client, "list_items", { status: "canceled" })).toEqual({
    items: [],
    nextCursor: null,
  });
});
