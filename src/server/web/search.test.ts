import { beforeAll, expect, test } from "vitest";
import { setupTestApp } from "../test-app.js";
import { webSeed } from "./test-seed.js";

const { request, addMember, addProject } = setupTestApp();

// biome-ignore lint/suspicious/noExplicitAny: loose response bodies for field reads
type Body = any;

const visible = addProject("Rocket launch");
const hidden = addProject("Rocket secret");
let cookie = "";

const file = (projectId: string, title: string) =>
  request("POST", "/api/v1/issues", { json: { projectId, title } });

beforeAll(async () => {
  cookie = await addMember("searcher", [visible.id]);
  await file(visible.id, "Fuel the rocket");
  await file(visible.id, "100% done_ish");
  await file(visible.id, "Paint");
  await file(hidden.id, "Rocket blueprint");
  const seed = webSeed(request);
  await seed.project("Rocket road", [visible.key, hidden.key]);
  await seed.project("Rocket vault", [hidden.key]);
  await seed.project("Moonshot", [visible.key], [], { slug: "rocket-moon" });
});

const search = async (q: string) => {
  const res = await request(
    "GET",
    `/api/web/search?q=${encodeURIComponent(q)}`,
    { key: null, cookie },
  );
  return { status: res.status, body: (await res.json()) as Body };
};

test("finds visible items by title, visible products by name and visible projects by name or slug, and nothing of a hidden product", async () => {
  const { status, body } = await search("rocket");
  expect(status).toBe(200);
  expect(body).toEqual({
    items: [
      {
        key: `${visible.key}-1`,
        sourceKey: null,
        title: "Fuel the rocket",
        type: "issue",
        status: "triage",
        product: { key: visible.key, name: "Rocket launch" },
        waitingOn: null,
        ask: null,
        waitingSince: null,
      },
    ],
    products: [{ key: visible.key, name: "Rocket launch" }],
    projects: [
      { slug: "rocket-moon", name: "Moonshot" },
      { slug: "rocket-road", name: "Rocket road" },
    ],
  });
});

test("finds an item by its key and a product by its key", async () => {
  const { body } = await search(`${visible.key.toLowerCase()}-3`);
  expect(body.items.map((i: Body) => i.title)).toEqual(["Paint"]);
  const byProductKey = await search(visible.key);
  expect(byProductKey.body.products).toEqual([
    { key: visible.key, name: "Rocket launch" },
  ]);
  const hiddenKey = await search(hidden.key);
  expect(hiddenKey.body).toEqual({ items: [], products: [], projects: [] });
});

test("matches % and _ literally", async () => {
  expect((await search("%")).body.items.map((i: Body) => i.title)).toEqual([
    "100% done_ish",
  ]);
  expect((await search("F_el")).body.items).toEqual([]);
});

test("an empty query is a 422", async () => {
  expect((await search(" ")).status).toBe(422);
});

test("an item whose key is the query comes first, ahead of the 20 newest items whose keys only contain it", async () => {
  const many = addProject("Many items");
  const reader = await addMember("exact-searcher", [many.id]);
  for (let n = 1; n <= 120; n++) await file(many.id, `item ${n}`);
  const res = await request(
    "GET",
    `/api/web/search?q=${encodeURIComponent(`${many.key.toLowerCase()}-1`)}`,
    { key: null, cookie: reader },
  );
  const { items } = (await res.json()) as Body;
  expect(items).toHaveLength(20);
  expect(items[0]).toMatchObject({ key: `${many.key}-1`, title: "item 1" });
});

test("an item whose source key is the query comes first, ahead of the 20 newest items whose source keys only contain it", async () => {
  const issues = [1, ...Array.from({ length: 30 }, (_, i) => 100 + i)].map(
    (n, i) => ({
      externalRef: `src-${n}`,
      sourceKey: `SRC-${n}`,
      title: `imported ${n}`,
      status: "Todo",
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
    }),
  );
  const imported = await request("POST", "/api/v1/import", {
    json: {
      externalRef: "src-product",
      key: "SRCP",
      name: "Imported keys",
      issues,
    },
  });
  expect(imported.status).toBe(200);
  const { product } = (await imported.json()) as Body;
  const reader = await addMember("source-key-searcher", [product.id]);
  const res = await request("GET", "/api/web/search?q=src-1", {
    key: null,
    cookie: reader,
  });
  const { items } = (await res.json()) as Body;
  expect(items).toHaveLength(20);
  expect(items[0]).toMatchObject({ sourceKey: "SRC-1", title: "imported 1" });
});

test("an item row carries whom it waits on, the ask and since when", async () => {
  const filed = (await (
    await file(visible.id, "Waiting on a pad")
  ).json()) as Body;
  const set = (await (
    await request("PATCH", `/api/v1/items/${filed.key}`, {
      json: { waiting_on: "Justin", ask: "Pick a pad" },
    })
  ).json()) as Body;
  const { body } = await search("waiting on a pad");
  expect(body.items).toEqual([
    {
      key: filed.key,
      sourceKey: null,
      title: "Waiting on a pad",
      type: "issue",
      status: "triage",
      product: { key: visible.key, name: "Rocket launch" },
      waitingOn: "Justin",
      ask: "Pick a pad",
      waitingSince: set.waitingSince,
    },
  ]);
});
