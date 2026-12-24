import { expect, test } from "vitest";
import { createParkedWorker } from "../parked/worker.js";
import { createService } from "../service/index.js";
import { setupTestApp } from "../test-app.js";
import { type Body, webSeed } from "./test-seed.js";

const { db, bus, webhooks, pullRequests, request, addMember, addProject } =
  setupTestApp();
const seed = webSeed(request);
const service = createService({ db, bus, webhooks, pullRequests });

const HOUR = 3_600_000;
const reason = "The price check runs then";

async function park(key: string, until: number) {
  const res = await request("PATCH", `/api/v1/items/${key}`, {
    json: {
      parked_until: new Date(until).toISOString(),
      parked_reason: reason,
    },
  });
  expect(res.status, await res.clone().text()).toBe(200);
}

test("a parked item shows its date to people on its page, lists and search, and leaves Working now until it is back", async () => {
  const product = addProject("parking");
  const cookie = await addMember("parkingmember", [product.id]);
  const key = await seed.item(product.key, "todo", {
    title: "Check the zebra price",
    status: "in_progress",
  });
  const read = async (path: string) => (await seed.get(path, cookie)).body;
  const working = async () =>
    (await read("/working-now")).entries.map((e: Body) => e.item.key);
  expect(await working()).toEqual([key]);

  const until = Date.now() + HOUR;
  const parkedUntil = new Date(until).toISOString();
  await park(key, until);
  expect(await working()).toEqual([]);
  expect((await read("/working-now")).total).toBe(0);
  expect(await read(`/items/${key}`)).toMatchObject({
    workflowState: "parked",
    parkedUntil,
    parkedReason: reason,
    parkedBy: { name: "tester", kind: "bot" },
  });
  expect((await read(`/products/${product.key}/items`)).items).toMatchObject([
    { key, parkedUntil },
  ]);
  expect((await read("/search?q=zebra")).items).toMatchObject([
    { key, parkedUntil },
  ]);

  await createParkedWorker({ service, now: () => until }).tick();
  expect(await working()).toEqual([key]);
  expect(await read(`/items/${key}`)).toMatchObject({
    workflowState: "in_progress",
    parkedUntil: null,
    parkedReason: null,
    parkedBy: null,
  });
});

test("neither parking an item nor its coming back shows in the feed or on the item's timeline", async () => {
  const product = addProject("quiet parking");
  const cookie = await addMember("quietmember", [product.id]);
  const key = await seed.item(product.key, "todo");
  const shown = async () => ({
    feed: (await seed.get("/feed", cookie)).body.entries,
    timeline: (await seed.get(`/items/${key}`, cookie)).body.timeline,
  });
  const before = await shown();
  expect(before.feed).not.toEqual([]);
  const until = Date.now() + HOUR;
  await park(key, until);
  await createParkedWorker({ service, now: () => until }).tick();
  expect(await shown()).toEqual(before);
});
