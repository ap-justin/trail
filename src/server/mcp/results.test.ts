import { expect, test } from "vitest";
import { createBot } from "../service/keys.js";
import { projectKey, setupTestApp } from "../test-app.js";
import { type Body, mcpClients } from "./test-client.js";

const { app, db } = setupTestApp();
const { connect, call } = mcpClients(app);

/** An MCP client of a new bot that owns one product. */
async function owner(name: string) {
  const { key } = createBot(db, name);
  const client = await connect(key);
  const product = await call(client, "create_product", {
    key: projectKey(),
    name,
  });
  return { client, product: product.key as string };
}

test("a short list row and a short update answer carry a result only when the item has one, or the update sent null; get_item and a full list always do", async () => {
  const { client, product } = await owner("Lena");
  const shipped = await call(client, "add_todo", { title: "Ship", product });
  const silent = await call(client, "add_todo", { title: "Tidy", product });
  const answer = await call(client, "update_item", {
    item: shipped.key,
    status: "done",
    result: "Live in 2.1",
  });
  expect(answer.result).toBe("Live in 2.1");
  expect(
    await call(client, "update_item", { item: silent.key, status: "done" }),
  ).not.toHaveProperty("result");

  const rows = async (full: boolean) => {
    const list = await call(client, "list_items", {
      product,
      status: "done",
      full,
    });
    return Object.fromEntries(list.items.map((i: Body) => [i.key, i]));
  };
  const short = await rows(false);
  expect(short[shipped.key].result).toBe("Live in 2.1");
  expect(short[silent.key]).not.toHaveProperty("result");
  const full = await rows(true);
  expect(full[shipped.key].result).toBe("Live in 2.1");
  expect(full[silent.key].result).toBeNull();
  expect((await call(client, "get_item", { item: silent.key })).result).toBe(
    null,
  );

  const cleared = await call(client, "update_item", {
    item: shipped.key,
    result: null,
  });
  expect(cleared).toHaveProperty("result", null);
  expect(
    await call(client, "update_item", { item: silent.key, result: null }),
  ).toHaveProperty("result", null);
});

test("the inbox entry that says an issue ended carries its result, and one without a result or for another reason has none", async () => {
  const { client, product } = await owner("Omar");
  const filer = await connect(createBot(db, "Mina").key);
  const file = async (title: string) =>
    (await call(filer, "file_issue", { product, title })).key as string;
  const withResult = await file("Export drops a row");
  const without = await file("Slow search");
  const mentioned = await file("Odd colors");
  await call(client, "update_item", {
    item: withResult,
    status: "done",
    result: "The writer flushes the last row",
  });
  await call(client, "update_item", { item: without, status: "canceled" });
  await call(client, "update_item", {
    item: mentioned,
    status: "done",
    result: "Colors match again",
  });
  await call(client, "add_comment", { item: mentioned, body: "@Mina look" });

  const inbox = await call(filer, "list_inbox", { includeItems: true });
  expect(
    Object.fromEntries(
      inbox.items.map((e: Body) => [e.key, [e.reason, e.result]]),
    ),
  ).toEqual({
    [withResult]: ["ended", "The writer flushes the last row"],
    [without]: ["ended", undefined],
    [mentioned]: ["mention", undefined],
  });
});
