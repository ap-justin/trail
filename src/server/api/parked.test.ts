import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { idempotencyKey } from "../db/schema.js";
import { createParkedWorker } from "../parked/worker.js";
import { createService } from "../service/index.js";
import { projectKey, setupTestApp } from "../test-app.js";

const { bot, db, bus, webhooks, pullRequests, request } = setupTestApp();
const service = createService({ db, bus, webhooks, pullRequests });

// biome-ignore lint/suspicious/noExplicitAny: loose response bodies for field reads
type Body = Record<string, any>;

const DAY = 86_400_000;
const inDays = (days: number) =>
  new Date(Date.now() + days * DAY).toISOString();
const reason = "The price check runs then";
const notParked = { parkedUntil: null, parkedReason: null, parkedBy: null };

async function api(
  method: string,
  path: string,
  json?: object,
  headers: Record<string, string> = {},
) {
  const res = await request(method, `/api/v1${path}`, { json, headers });
  return { status: res.status, body: (await res.json()) as Body };
}

async function ok(method: string, path: string, json?: object) {
  const { status, body } = await api(method, path, json);
  expect(status, JSON.stringify(body)).toBeLessThan(300);
  return body;
}

async function newProduct() {
  const key = projectKey();
  await ok("POST", "/products", { key, name: key });
  return key;
}

const add = (product: string, title: string, extra: object = {}) =>
  ok("POST", "/items", { type: "todo", product, title, ...extra });
const patch = (key: string, json: object) =>
  api("PATCH", `/items/${key}`, json);

async function refusal(key: string, json: object) {
  const { status, body } = await patch(key, json);
  expect(status, JSON.stringify(body)).toBe(422);
  return body.error.message as string;
}

test("a parked item answers with its date, reason and bot, takes a new reason alone, and null clears it", async () => {
  const { key } = await add(await newProduct(), "check the price");
  const until = Date.now() + 2 * DAY;
  // the same instant, written with an offset
  const sent = new Date(until + 8 * 3_600_000)
    .toISOString()
    .replace("Z", "+08:00");
  const set = await ok("PATCH", `/items/${key}`, {
    parked_until: sent,
    parked_reason: `  ${reason} `,
  });
  const park = {
    parkedUntil: new Date(until).toISOString(),
    parkedReason: reason,
    parkedBy: bot.actor.id,
    workflowState: "parked",
  };
  expect(set).toMatchObject(park);
  expect(await ok("GET", `/items/${key}`)).toMatchObject(park);

  expect(
    await ok("PATCH", `/items/${key}`, { parked_reason: "Moved by a day" }),
  ).toMatchObject({ ...park, parkedReason: "Moved by a day" });

  expect(
    await ok("PATCH", `/items/${key}`, { parked_until: null }),
  ).toMatchObject({ ...notParked, workflowState: "ready" });
});

test("a time in the past, over a year ahead or without an offset is refused with what to send", async () => {
  const { key } = await add(await newProduct(), "bad dates");
  const at = (parked_until: string) =>
    refusal(key, { parked_until, parked_reason: reason });
  expect(await at(inDays(-1))).toMatch(/parked_until.*(ahead|future|later)/);
  expect(await at(inDays(400))).toMatch(/parked_until.*year/);
  expect(await at(inDays(1).replace("Z", ""))).toMatch(/offset/);
  expect(await ok("GET", `/items/${key}`)).toMatchObject(notParked);
});

test("a date and its reason go together, and the reason is 1 to 280 characters", async () => {
  const { key } = await add(await newProduct(), "halves");
  const parked_until = inDays(1);
  expect(await refusal(key, { parked_until })).toMatch(/send parked_reason/);
  expect(await refusal(key, { parked_reason: reason })).toMatch(
    /send parked_until/,
  );
  expect(
    await refusal(key, { parked_until: null, parked_reason: reason }),
  ).toMatch(/send it alone/);
  await refusal(key, { parked_until, parked_reason: "   " });
  await refusal(key, { parked_until, parked_reason: "x".repeat(281) });
  await refusal(key, { parked_until, parked_reason: "Two\nlines" });
  expect(
    (await patch(key, { parked_until, parked_reason: "x".repeat(280) })).status,
  ).toBe(200);
});

test("only an open or in_progress item can be parked", async () => {
  const product = await newProduct();
  const park = { parked_until: inDays(1), parked_reason: reason };
  const triage = await ok("POST", "/items", {
    type: "issue",
    product,
    title: "in triage",
  });
  const note = await ok("POST", "/items", {
    type: "note",
    product,
    title: "a note",
  });
  const done = await add(product, "finished");
  await patch(done.key, { status: "done" });
  expect(await refusal(triage.key, park)).toMatch(/is triage/);
  expect(await refusal(note.key, park)).toMatch(/note is never parked/);
  expect(await refusal(done.key, park)).toMatch(/is done/);

  const active = await add(product, "under way");
  expect(
    (await patch(active.key, { ...park, status: "in_progress" })).body,
  ).toMatchObject({ status: "in_progress", workflowState: "parked" });
});

test("a parked item leaves the ready list and every other state's, and the counts still add up", async () => {
  const product = await newProduct();
  const ready = await add(product, "ready");
  const active = await add(product, "active", {});
  const first = await add(product, "first");
  const blocked = await add(product, "blocked", { dependsOn: [first.key] });
  const waiting = await add(product, "waiting");
  const parks = [ready, active, blocked, waiting].map((i) => i.key);
  const { slug } = await ok("POST", "/projects", {
    name: `parks ${product}`,
    products: [product],
  });
  await ok("POST", `/projects/${slug}/items`, { items: [first.key, ...parks] });
  await patch(active.key, { status: "in_progress" });
  await patch(waiting.key, { waiting_on: "Sam", ask: "Which one?" });

  const listed = async (query: string) =>
    (await ok("GET", `/items?product=${product}&${query}`)).items
      .map((i: Body) => i.title)
      .sort();
  const workflow = async () => (await ok("GET", `/projects/${slug}`)).workflow;
  const counts = async () => (await workflow()).counts;
  expect(await counts()).toEqual({
    done: 0,
    inProgress: 1,
    ready: 2,
    blocked: 1,
    parked: 0,
    waitingOn: 1,
  });

  const parkedUntil = inDays(1);
  for (const key of parks) {
    await ok("PATCH", `/items/${key}`, {
      parked_until: parkedUntil,
      parked_reason: reason,
    });
  }
  expect(await listed("workflow_state=parked")).toEqual([
    "active",
    "blocked",
    "ready",
  ]);
  expect(await listed("workflow_state=waiting_on")).toEqual(["waiting"]);
  expect(await listed("workflow_state=in_progress")).toEqual([]);
  expect(await listed("workflow_state=blocked")).toEqual([]);
  expect(await listed("ready=true")).toEqual(["first"]);
  expect(await counts()).toEqual({
    done: 0,
    inProgress: 0,
    ready: 1,
    blocked: 0,
    parked: 3,
    waitingOn: 1,
  });
  expect((await workflow()).steps).toContainEqual(
    expect.objectContaining({
      key: ready.key,
      parkedUntil,
      parkedReason: reason,
    }),
  );

  await createParkedWorker({
    service,
    now: () => Date.now() + 2 * DAY,
  }).tick();
  expect(await listed("workflow_state=parked")).toEqual([]);
  expect(await listed("workflow_state=in_progress")).toEqual(["active"]);
  expect(await listed("ready=true")).toEqual(["first", "ready"]);
});

test("an import re-run that finishes a parked item unparks it too", async () => {
  const imported = (status: string) => ({
    externalRef: "P-PARK",
    key: "IPK",
    name: "Imported parks",
    issues: [
      {
        externalRef: "lin-park",
        title: "carry over",
        status,
        createdAt: "2026-01-02T03:04:05.000Z",
      },
    ],
  });
  await ok("POST", "/import", imported("Todo"));
  await ok("PATCH", "/items/IPK-1", {
    parked_until: inDays(1),
    parked_reason: reason,
  });
  await ok("POST", "/import", imported("Done"));
  expect(await ok("GET", "/items/IPK-1")).toMatchObject({
    status: "done",
    ...notParked,
  });
});

test("a retried park replays its first answer, and the same key with another date or reason is refused", async () => {
  const { key } = await add(await newProduct(), "retried");
  const headers = { "Idempotency-Key": "park-once" };
  const json = { parked_until: inDays(1), parked_reason: reason };
  const send = (body: object) => api("PATCH", `/items/${key}`, body, headers);
  const first = await send(json);
  expect(first.status).toBe(200);
  // cleared since, so a second write would show
  await ok("PATCH", `/items/${key}`, { parked_until: null });
  expect(await send(json)).toEqual(first);
  expect(await ok("GET", `/items/${key}`)).toMatchObject(notParked);
  for (const other of [
    { ...json, parked_until: inDays(2) },
    { ...json, parked_reason: "Another reason" },
  ]) {
    expect((await send(other)).status).toBe(422);
  }
});

test("an answer stored before items could be parked replays with nulls", async () => {
  const { key } = await add(await newProduct(), "old replay");
  const headers = { "Idempotency-Key": "before parking" };
  const send = () => api("PATCH", `/items/${key}`, { priority: 2 }, headers);
  const first = await send();
  const row = db
    .select()
    .from(idempotencyKey)
    .where(eq(idempotencyKey.key, "before parking"))
    .get();
  const { parkedUntil, parkedReason, parkedBy, ...old } = (row?.response ??
    {}) as Body;
  expect({ parkedUntil, parkedReason, parkedBy }).toEqual(notParked);
  db.update(idempotencyKey)
    .set({ response: old })
    .where(eq(idempotencyKey.key, "before parking"))
    .run();
  expect(await send()).toEqual(first);
  expect(first.body).toMatchObject(notParked);
});

test("a new item can't be parked as it is created", async () => {
  const product = await newProduct();
  const { status, body } = await api("POST", "/items", {
    type: "todo",
    product,
    title: "parked at birth",
    parked_until: inDays(1),
    parked_reason: reason,
  });
  expect(status).toBe(422);
  expect(body.error.message).toMatch(/parked_until.*PATCH/);
});
