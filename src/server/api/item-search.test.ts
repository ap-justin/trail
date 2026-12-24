import { beforeAll, expect, test } from "vitest";
import { createBot } from "../service/keys.js";
import { atFakeTimeAsync, projectKey, setupTestApp } from "../test-app.js";

const { db, bot, request } = setupTestApp();

// biome-ignore lint/suspicious/noExplicitAny: loose response bodies for field reads
type Body = Record<string, any>;

async function post(path: string, json: Body) {
  const res = await request("POST", `/api/v1${path}`, { json });
  expect(res.status, JSON.stringify(await res.clone().json())).toBeLessThan(
    300,
  );
  return (await res.json()) as Body;
}

const newProduct = (name: string) =>
  post("/products", { key: projectKey(), name });

const addTodos = (product: string, titles: string[]) =>
  atFakeTimeAsync(
    titles.map(
      (title) => () => post("/items", { type: "todo", product, title }),
    ),
  );

const list = async (args: Record<string, string>, key = bot.key) => {
  const res = await request(
    "GET",
    `/api/v1/items?${new URLSearchParams(args)}`,
    { key },
  );
  return (await res.json()) as Body;
};

const titles = (page: Body) => page.items.map((i: Body) => i.title);

/** Every page of a search, one item at a time. */
async function walk(args: Record<string, string>) {
  const seen: Body[] = [];
  let cursor: string | null = "";
  while (cursor !== null) {
    const page: Body = await list({
      ...args,
      limit: "1",
      ...(cursor && { cursor }),
    });
    seen.push(...page.items);
    cursor = page.nextCursor;
  }
  return seen;
}

let open: Body;
let secret: Body;
beforeAll(async () => {
  open = await newProduct("open");
  secret = await newProduct("secret");
  await addTodos(open.key, ["Fuel the rocket", "Paint the ROCKET", "Lunch"]);
  await addTodos(secret.key, ["Rocket blueprint"]);
});

test("query lists the items whose title holds the text, in any case, newest first", async () => {
  expect(titles(await list({ query: " rocket " }))).toEqual([
    "Rocket blueprint",
    "Paint the ROCKET",
    "Fuel the rocket",
  ]);
});

test("a key limited to one product finds only that product's items, by title and by key", async () => {
  const { key } = createBot(db, "open only", {
    scope: { products: [open.key] },
  });
  expect(titles(await list({ query: "rocket" }, key))).toEqual([
    "Paint the ROCKET",
    "Fuel the rocket",
  ]);
  expect(titles(await list({ query: `${secret.key}-1` }, key))).toEqual([]);
  // the same search finds it for a key that reaches it
  expect(titles(await list({ query: `${secret.key}-1` }))).toEqual([
    "Rocket blueprint",
  ]);
});

test("% and _ in query are matched as themselves", async () => {
  const product = await newProduct("wildcards");
  await addTodos(product.key, ["100% done_ish", "plain"]);
  const find = async (query: string) =>
    titles(await list({ product: product.key, query }));
  expect(await find("%")).toEqual(["100% done_ish"]);
  expect(await find("e_i")).toEqual(["100% done_ish"]);
  expect(await find("p_ain")).toEqual([]);
});

test("the item whose key is the query comes first, and the pages after it hold the rest once each", async () => {
  const product = await newProduct("exact");
  await addTodos(
    product.key,
    Array.from({ length: 12 }, (_, n) => `todo ${n + 1}`),
  );
  const found = await walk({ query: `${product.key.toLowerCase()}-1` });
  expect(found.map((i) => i.key)).toEqual(
    [1, 12, 11, 10].map((n) => `${product.key}-${n}`),
  );
});

test("the item whose source key is the query comes first, ahead of newer ones that only contain it", async () => {
  const key = projectKey();
  await post("/import", {
    externalRef: "imported-product",
    key,
    name: "imported",
    issues: [1, 10, 11].map((n) => ({
      externalRef: `src-${n}`,
      sourceKey: `SRC-${n}`,
      title: `imported ${n}`,
      status: "Todo",
      createdAt: `2026-01-${10 + n}T00:00:00.000Z`,
    })),
  });
  expect(titles(await list({ query: "src-1" }))).toEqual([
    "imported 1",
    "imported 11",
    "imported 10",
  ]);
});

test("query narrows the other filters, page by page", async () => {
  const product = await newProduct("filtered");
  const made = await addTodos(product.key, [
    "ship one",
    "ship two",
    "other",
    "ship three",
    "ship four",
  ]);
  const move = (n: number, status: string) =>
    request("PATCH", `/api/v1/items/${made[n]?.key}`, { json: { status } });
  await move(1, "done");
  await move(3, "in_progress");
  const found = await walk({
    product: product.key,
    query: "ship",
    status: "open,in_progress",
  });
  expect(found.map((i) => i.title)).toEqual([
    "ship four",
    "ship three",
    "ship one",
  ]);
});

test("a cursor goes back only to the kind of list it came from: a search's to a search, a plain list's to a plain list", async () => {
  const searched = await list({ query: "rocket", limit: "1" });
  expect((await list({ cursor: searched.nextCursor })).error).toEqual({
    code: "validation_failed",
    message:
      "cursor was issued for a list with query, and this is a list without query or order newest: repeat the arguments the cursor came from, or drop it to start over",
  });
  const plain = await list({ limit: "1" });
  expect(
    (await list({ query: "rocket", cursor: plain.nextCursor })).error,
  ).toEqual({
    code: "validation_failed",
    message:
      "cursor was issued for a list without query or order newest, and this is a list with query: repeat the arguments the cursor came from, or drop it to start over",
  });
});

test("a blank query is refused rather than listing everything", async () => {
  expect((await list({ query: "  " })).error).toEqual({
    code: "validation_failed",
    message:
      "query is blank: send part of an item's title or its key, like TRL-12, or leave query out",
  });
});
