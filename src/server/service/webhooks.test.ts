import { eq } from "drizzle-orm";
import { beforeEach, expect, test } from "vitest";
import {
  activityEvent,
  apiKey,
  product,
  webhookDelivery,
  webhookSubscription,
} from "../db/schema.js";
import { projectKey, setupTestApp, testWebhookSettings } from "../test-app.js";
import { buildEnvelope } from "../webhooks/payload.js";
import { createWebhookWorker } from "../webhooks/worker.js";
import { createService } from "./index.js";
import { createBot, replaceKeyScope } from "./keys.js";

// the app and the worker share one clock that stands still until a test moves it
let clock = Date.now();
const now = () => clock;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const {
  db,
  bus,
  app,
  bot,
  request,
  published,
  addBot,
  webhooks,
  pullRequests,
} = setupTestApp({
  webhooks: { now },
});
const sent: string[] = [];
let answer = 503;
const worker = () =>
  createWebhookWorker({
    db,
    bus,
    settings: testWebhookSettings({
      now,
      transport: async ({ body }) => {
        sent.push(body);
        return { status: answer };
      },
    }),
    backoffMs: [MINUTE],
    pauseAfter: 1000,
  });

beforeEach(() => {
  db.delete(webhookSubscription).run();
  sent.length = 0;
  answer = 503;
  clock = Date.now();
});

// biome-ignore lint/suspicious/noExplicitAny: loose response bodies for field reads
type Body = Record<string, any>;
const api = async (method: string, path: string, json?: unknown) => {
  const res = await request(method, `/api/v1${path}`, { json });
  expect(res.status, `${method} ${path}`).toBeLessThan(300);
  return (await res.json()) as Body;
};
async function newProject() {
  const key = projectKey();
  await api("POST", "/projects", { key, name: `Project ${key}` });
  return key;
}
const subscribe = (projects: string[], url: string) =>
  api("POST", "/webhooks", {
    url,
    secret: "whsec_service_0123456789abcdef",
    projects,
    includeOwnEvents: true,
  });
/** Queues one delivery at the current clock, a label named `name`; its retry window starts then. */
async function addLabel(key: string, name: string) {
  await api("POST", `/products/${key}/labels`, { name });
  db.update(webhookDelivery)
    .set({ createdAt: new Date(clock) })
    .where(eq(webhookDelivery.seq, maxSeq()))
    .run();
}
const maxSeq = () =>
  Math.max(
    ...db
      .select()
      .from(webhookDelivery)
      .all()
      .map((d) => d.seq),
  );
const pause = (id: string) =>
  db
    .update(webhookSubscription)
    .set({ pausedAt: new Date(clock), consecutiveFailures: 8 })
    .where(eq(webhookSubscription.id, id))
    .run();
/** Each delivery's status, in event order. */
const statuses = () =>
  db
    .select({ status: webhookDelivery.status })
    .from(webhookDelivery)
    .orderBy(webhookDelivery.seq)
    .all()
    .map((d) => d.status);

test("a resume gives back the paused time each delivery waited through, not the whole pause", async () => {
  const key = await newProject();
  const hook = await subscribe([key], "https://bot.example.com/window");
  await addLabel(key, "before");
  clock += 2 * HOUR;
  pause(hook.id);
  clock += 7 * DAY - HOUR;
  await addLabel(key, "during");
  clock += HOUR;
  const resumedAt = clock;
  await api("PATCH", `/webhooks/${hook.id}`, {});
  const w = worker();

  // "before" lived 2 hours of its window ahead of the pause, so 22 are left
  clock = resumedAt + 21 * HOUR;
  await w.tick();
  expect(statuses()).toEqual(["pending", "pending"]);
  clock = resumedAt + 22 * HOUR + MINUTE;
  await w.tick();
  expect(statuses()).toEqual(["failed", "pending"]);
  // "during" was queued inside the pause, so its whole 24 hours start at the resume
  clock = resumedAt + 24 * HOUR + MINUTE;
  await w.tick();
  expect(statuses()).toEqual(["failed", "failed"]);
});

test("updating or rotating a webhook that isn't paused leaves its retry's backoff alone", async () => {
  const key = await newProject();
  const hook = await subscribe([key], "https://bot.example.com/backoff");
  await addLabel(key, "retrying");
  const w = worker();
  await w.tick();
  expect(sent).toHaveLength(1);

  // the one-minute backoff is running; neither change may cut it short
  clock += 10_000;
  await api("PATCH", `/webhooks/${hook.id}`, { projects: [key] });
  await w.tick();
  await api("PUT", `/webhooks/${hook.id}/secret`, {
    secret: "whsec_service_rotated_0123456789",
  });
  await w.tick();
  expect(sent).toHaveLength(1);

  clock += MINUTE;
  await w.tick();
  expect(sent).toHaveLength(2);
});

test("a create replayed under its idempotency key queues no second delivery", async () => {
  const key = await newProject();
  await subscribe([key], "https://bot.example.com/replay");
  const post = () =>
    app.request(`/api/v1/products/${key}/labels`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bot.key}`,
        "content-type": "application/json",
        "idempotency-key": "replay-once",
      },
      body: JSON.stringify({ name: "once" }),
    });
  const first = await post();
  const again = await post();
  expect(first.status).toBe(201);
  const [made, replayed] = (await Promise.all([
    first.json(),
    again.json(),
  ])) as Body[];
  expect(replayed?.id).toBe(made?.id);
  expect(statuses()).toEqual(["pending"]);
});

test("a label, a status update and a product change each describe their product", async () => {
  const PUBLIC = "https://trail.example";
  const key = await newProject();
  const since = published.length;
  await api("POST", `/products/${key}/labels`, { name: "flaky" });
  await api("POST", `/products/${key}/status-updates`, {
    body: "shipping friday",
    health: "on_track",
  });
  await api("PATCH", `/products/${key}`, { name: "Renamed" });
  const sent = published
    .slice(since)
    .map((event) => buildEnvelope(db, event, PUBLIC).data as Body);
  const subjects = sent.map(({ subject, url }) => ({
    type: subject.type,
    key: subject.key,
    title: subject.title,
    url,
  }));
  const url = `${PUBLIC}/products/${key}`;
  expect(subjects).toEqual([
    { type: "label", key, title: "flaky", url },
    { type: "status_update", key, title: "Status update: on_track", url },
    { type: "product", key, title: "Renamed", url },
  ]);
  for (const data of sent) {
    expect(data.product).toEqual({ key, name: expect.any(String) });
    // project stays as the deprecated alias of product for one release
    expect(data.project).toEqual(data.product);
    expect(data.projectSlug).toBeNull();
  }
});

test("an item event carries its product and its type; a project's own event its slug and no product", async () => {
  const key = await newProject();
  const since = published.length;
  const item = (await (
    await request("POST", "/api/v1/items", {
      json: { type: "todo", product: key, title: "typed" },
    })
  ).json()) as Body;
  await api("POST", "/projects", {
    name: "payloads",
    slug: "payloads",
    products: [key],
  });
  const [created, project] = published
    .slice(since)
    .map((event) => buildEnvelope(db, event, "https://trail.example"));
  expect(created?.type).toBe("trail.issue.created");
  expect(created?.data).toMatchObject({
    product: { key },
    project: { key },
    projectSlug: null,
    subject: { type: "issue", key: item.key, title: "typed", itemType: "todo" },
    url: `https://trail.example/issues/${item.key}`,
    payload: { type: "todo", product: key },
  });
  expect(project?.type).toBe("trail.project.created");
  expect(project?.data).toMatchObject({
    product: null,
    project: null,
    projectSlug: "payloads",
    subject: { type: "project", key: "payloads", title: "payloads" },
    url: "https://trail.example/projects/payloads",
  });
});

test("a product event is queued as trail.product.*, as it is stored, and for one release as its old trail.project.* too", async () => {
  const key = await newProject();
  await subscribe([key], "https://bot.example.com/product-events");
  const since = published.length;
  await api("PATCH", `/products/${key}`, { name: "Renamed again" });
  const [event] = published.slice(since);
  if (!event) throw new Error("the PATCH published no event");
  expect(event.action).toBe("product.updated");
  expect(buildEnvelope(db, event, undefined).type).toBe(
    "trail.product.updated",
  );
  expect(
    db
      .select({ type: webhookDelivery.type })
      .from(webhookDelivery)
      .where(eq(webhookDelivery.eventId, event.id))
      .all(),
  ).toEqual([
    { type: "trail.product.updated" },
    { type: "trail.project.updated" },
  ]);
});

test("an item event is queued once per type, as trail.issue.* and for one release as trail.item.* too, on each webhook following it", async () => {
  const key = await newProject();
  const hooks = [
    await subscribe([key], "https://bot.example.com/items-one"),
    await subscribe([key], "https://bot.example.com/items-two"),
  ];
  const since = published.length;
  await api("POST", "/items", { type: "todo", product: key, title: "queued" });
  const [event] = published.slice(since);
  if (!event) throw new Error("the POST published no event");
  expect(event.action).toBe("issue.created");
  const queued = db
    .select({
      subscriptionId: webhookDelivery.subscriptionId,
      type: webhookDelivery.type,
    })
    .from(webhookDelivery)
    .where(eq(webhookDelivery.eventId, event.id))
    .all();
  for (const hook of hooks) {
    expect(
      queued
        .filter((d) => d.subscriptionId === hook.id)
        .map((d) => d.type)
        .sort(),
      hook.url,
    ).toEqual(["trail.issue.created", "trail.item.created"]);
  }
  expect(queued).toHaveLength(4);
});

test("a webhook on two projects gets their events in the order they happened, around another bot's writes", async () => {
  answer = 200;
  const p = await newProject();
  const q = await newProject();
  await subscribe([p, q], "https://bot.example.com/two-projects");
  const other = addBot("interleaver");
  const asOther = async (title: string, projectId: string) => {
    const res = await request("POST", "/api/v1/issues", {
      json: { projectId, title },
      key: other.key,
    });
    expect(res.status).toBe(201);
  };
  const otherProject = projectKey();
  expect(
    (
      await request("POST", "/api/v1/projects", {
        json: { key: otherProject, name: "Elsewhere" },
        key: other.key,
      })
    ).status,
  ).toBe(201);

  await addLabel(q, "q1");
  await asOther("x1", otherProject);
  await addLabel(p, "p1");
  await asOther("x2", otherProject);
  await addLabel(q, "q2");

  const w = worker();
  for (let i = 0; i < 10 && sent.length < 3; i++) await w.tick();
  expect(
    sent.map((body) => JSON.parse(body).data.subject.title as string),
  ).toEqual(["q1", "p1", "q2"]);
});

test("a ping to a webhook whose stored secret can't be read says to rotate it, and sends nothing", async () => {
  const key = await newProject();
  const hook = await api("POST", "/webhooks", {
    url: "https://bot.example.com/unreadable",
    secret: "whsec_unreadable_0123456789",
    projects: [key],
  });
  // as after BETTER_AUTH_SECRET changes: the ciphertext no longer opens
  db.update(webhookSubscription)
    .set({ secretCipher: "v1.AAAA.AAAA.AAAA" })
    .where(eq(webhookSubscription.id, hook.id))
    .run();
  const result = await api("POST", `/webhooks/${hook.id}/ping`);
  expect(result).toMatchObject({ delivered: false, status: null });
  expect(result.error).toContain("rotate_webhook_secret");
  expect(sent).toEqual([]);
});

/** Each delivery's project key and status, in event order. */
const deliveriesByProject = () =>
  db
    .select({ key: product.key, status: webhookDelivery.status })
    .from(webhookDelivery)
    .innerJoin(activityEvent, eq(activityEvent.id, webhookDelivery.eventId))
    .innerJoin(product, eq(product.id, activityEvent.productId))
    .orderBy(webhookDelivery.seq)
    .all()
    .map((d) => `${d.key}:${d.status}`);

test("dropping a project from a paused webhook drops its backlog for that project, and the resume sends only the rest", async () => {
  const a = await newProject();
  const b = await newProject();
  const hook = await subscribe([a, b], "https://bot.example.com/narrowed");
  await addLabel(a, "kept");
  await addLabel(b, "dropped");
  pause(hook.id);

  await api("PATCH", `/webhooks/${hook.id}`, { projects: [a] });
  expect(deliveriesByProject()).toEqual([`${a}:pending`]);

  answer = 200;
  const w = worker();
  await w.tick();
  await w.tick();
  expect(
    sent.map((body) => JSON.parse(body).data.subject.title as string),
  ).toEqual(["kept"]);
});

test("widening a webhook's projects keeps its queued deliveries", async () => {
  const a = await newProject();
  const b = await newProject();
  const hook = await subscribe([a], "https://bot.example.com/widened");
  await addLabel(a, "queued");

  await api("PATCH", `/webhooks/${hook.id}`, { projects: [a, b] });
  expect(deliveriesByProject()).toEqual([`${a}:pending`]);
});

test("dropping a project keeps the deliveries already made to it", async () => {
  answer = 200;
  const a = await newProject();
  const b = await newProject();
  const hook = await subscribe([a, b], "https://bot.example.com/history");
  await addLabel(b, "sent before");
  await worker().tick();
  expect(deliveriesByProject()).toEqual([`${b}:delivered`]);

  await api("PATCH", `/webhooks/${hook.id}`, { projects: [a] });
  expect(deliveriesByProject()).toEqual([`${b}:delivered`]);
});

test("an event and its deliveries are written in one transaction: a failed queueing leaves no event", async () => {
  const key = await newProject();
  await subscribe([key], "https://bot.example.com/atomic");
  db.$client.exec(
    "create trigger refuse_delivery before insert on webhook_delivery begin select raise(abort, 'queueing failed'); end",
  );
  try {
    const res = await request("POST", "/api/v1/issues", {
      json: { projectId: key, title: "never saved" },
    });
    expect(res.status).toBe(500);
  } finally {
    db.$client.exec("drop trigger refuse_delivery");
  }
  const titles = db.$client.prepare("select title from issue").pluck().all();
  expect(titles).not.toContain("never saved");
  expect(
    db.$client
      .prepare(
        "select count(*) from activity_event where action = 'issue.created' and product_id = (select id from product where key = ?)",
      )
      .pluck()
      .get(key),
  ).toBe(0);
});

test("a failed notice insert rolls back the item and its activity without waking the assignee", async () => {
  const product = await newProject();
  const assignee = addBot(`rollback-${product}`).actor;
  const activity = () => api("GET", `/activity?product=${product}`);
  const before = await activity();
  db.$client.exec(
    "create trigger refuse_notice before insert on item_inbox begin select raise(abort, 'notice failed'); end",
  );
  const woke: string[] = [];
  const stop = bus.subscribeItems(({ recipientId }) => woke.push(recipientId));
  try {
    const res = await request("POST", "/api/v1/items", {
      json: { product, type: "todo", title: "Draft", assignee: assignee.id },
    });
    expect(res.status).toBe(500);
  } finally {
    stop();
    db.$client.exec("drop trigger refuse_notice");
  }
  expect((await api("GET", `/items?product=${product}`)).items).toEqual([]);
  expect(await activity()).toEqual(before);
  expect(service.listUnifiedInbox(assignee).items).toEqual([]);
  expect(woke).toEqual([]);
});

test("replacing a key with inboxOnly keeps its inbox webhook delivering and stops its activity webhook", async () => {
  answer = 200;
  const prod = await newProject();
  const receiver = createBot(db, `inbox-receiver-${projectKey()}`);
  const receiverKeyId = db
    .select({ id: apiKey.id })
    .from(apiKey)
    .where(eq(apiKey.actorId, receiver.actor.id))
    .get()?.id;
  if (!receiverKeyId) throw new Error("expected receiver key");

  const subInbox = await request("POST", "/api/v1/webhooks", {
    key: receiver.key,
    json: {
      url: "https://bot.example.com/inbox-kept",
      secret: "whsec_inbox_0123456789abcdef",
      kind: "inbox",
    },
  });
  expect(subInbox.status).toBe(201);
  const inboxId = ((await subInbox.json()) as Body).id as string;

  const subAct = await request("POST", "/api/v1/webhooks", {
    key: receiver.key,
    json: {
      url: "https://bot.example.com/act-stopped",
      secret: "whsec_activity_0123456789abcdef",
      products: [prod],
    },
  });
  expect(subAct.status).toBe(201);
  const actId = ((await subAct.json()) as Body).id as string;

  replaceKeyScope(db, receiverKeyId, { inboxOnly: true });

  await addLabel(prod, "after-downgrade");
  const msg = await request("POST", "/api/v1/messages", {
    json: { to: receiver.actor.displayName, text: "ping after downgrade" },
  });
  expect(msg.status).toBe(201);

  const w = worker();
  await w.tick();
  await w.tick();

  const deliveries = db.select().from(webhookDelivery).all();
  const inboxDelivery = deliveries.find((d) => d.subscriptionId === inboxId);
  const actDelivery = deliveries.find((d) => d.subscriptionId === actId);
  expect(inboxDelivery?.status).toBe("delivered");
  expect(sent.some((s) => s.includes("trail.message.received"))).toBe(true);
  expect(actDelivery?.status).toBe("failed");
  expect(actDelivery?.lastError).toMatch(/lacks the read action/);
});

const service = createService({ db, bus, webhooks, pullRequests });
const endpoint = {
  url: "https://bot.example.com/overlap",
  secret: "whsec_service_0123456789abcdef",
};

test("skipInbox skips only an opted-in subscriber's overlapping event and leaves triage and queued deliveries alone", async () => {
  const owner = bot.actor;
  const peer = addBot("peer-overlap").actor;
  const writer = addBot("writer-overlap").actor;
  const product = projectKey();
  service.createProduct(owner, { key: product, name: product });
  const item = service.addTodo(owner, { product, title: "Triage" });
  const input = { ...endpoint, products: [product] };
  const hook = await service.createWebhook(owner, {
    ...input,
    skipInbox: true,
  });
  const plain = await service.createWebhook(owner, {
    ...input,
    url: "https://bot.example.com/ordinary",
  });
  const other = await service.createWebhook(peer, {
    ...input,
    skipInbox: true,
  });
  const deliveries = (id: string) =>
    db
      .select()
      .from(webhookDelivery)
      .where(eq(webhookDelivery.subscriptionId, id))
      .orderBy(webhookDelivery.seq)
      .all()
      .map((d) => d.type);
  const woke: string[] = [];
  const stop = bus.subscribeItems(({ recipientId }) => woke.push(recipientId));
  try {
    service.addComment(writer, { issueId: item.id, body: "Please check." });
    expect(woke).toEqual([owner.id]);
    expect(deliveries(hook.id)).toEqual([]);
    expect(deliveries(plain.id)).toEqual(["trail.comment.created"]);
    expect(deliveries(other.id)).toEqual(["trail.comment.created"]);
    expect(hook.skipInbox).toBe(true);
    expect(plain.skipInbox).toBe(false);
    service.fileIssue(writer, { product, title: "Needs triage" });
    expect(deliveries(hook.id)).toEqual([
      "trail.issue.created",
      "trail.item.created",
    ]);
    expect(woke).toEqual([owner.id]);
    await service.updateWebhook(owner, hook.id, { skipInbox: false });
    service.addComment(writer, { issueId: item.id, body: "Again." });
    expect(deliveries(hook.id)).toContain("trail.comment.created");
    await service.updateWebhook(owner, hook.id, { skipInbox: true });
    service.addComment(writer, { issueId: item.id, body: "Last." });
    expect(deliveries(hook.id)).toEqual([
      "trail.issue.created",
      "trail.item.created",
      "trail.comment.created",
    ]);
    service.unfollowItem(owner, item.key);
    woke.length = 0;
    const queued = deliveries(hook.id);
    service.addComment(writer, { issueId: item.id, body: "While muted." });
    expect(woke).toEqual([]);
    expect(deliveries(hook.id)).toEqual([...queued, "trail.comment.created"]);
    service.addComment(writer, {
      issueId: item.id,
      body: `@${owner.displayName} please check.`,
    });
    expect(woke).toEqual([owner.id]);
    expect(deliveries(hook.id)).toEqual([...queued, "trail.comment.created"]);
  } finally {
    stop();
  }
});

test("inbox webhooks reject skipInbox on both create and update even when false", async () => {
  const owner = bot.actor;
  const input = { ...endpoint, kind: "inbox" as const };
  await expect(
    service.createWebhook(owner, { ...input, skipInbox: false }),
  ).rejects.toThrow(/skipInbox/);
  const hook = await service.createWebhook(owner, input);
  await expect(
    service.updateWebhook(owner, hook.id, { skipInbox: true }),
  ).rejects.toThrow(/skipInbox/);
});

test("skipInbox preserves project membership when the same write also assigns the item", async () => {
  const owner = bot.actor;
  const product = projectKey();
  service.createProduct(owner, { key: product, name: product });
  const { slug } = service.createProject(owner, {
    name: "Overlap",
    products: [product],
  });
  const hook = await service.createWebhook(owner, {
    ...endpoint,
    projects: [slug],
    skipInbox: true,
  });
  service.fileIssue(addBot("project-writer").actor, {
    product,
    project: slug,
    assignee: owner.id,
    title: "Assigned",
  });
  expect(
    db
      .select({ type: webhookDelivery.type })
      .from(webhookDelivery)
      .where(eq(webhookDelivery.subscriptionId, hook.id))
      .all(),
  ).toEqual([{ type: "trail.project.item_added" }]);
});

test("skipInbox keeps the prerequisite update when a different item becomes ready", async () => {
  const writer = bot.actor;
  const assignee = addBot("dependent-assignee").actor;
  const product = projectKey();
  service.createProduct(writer, { key: product, name: product });
  const prerequisite = service.addTodo(writer, { product, title: "Draft" });
  const dependent = service.addTodo(writer, {
    product,
    title: "Review",
    assignee: assignee.id,
    dependsOn: [prerequisite.key],
  });
  const hook = await service.createWebhook(assignee, {
    ...endpoint,
    products: [product],
    skipInbox: true,
  });

  service.updateItem(writer, prerequisite.id, { status: "done" });
  expect(service.listUnifiedInbox(assignee).items).toMatchObject([
    { key: dependent.key, reason: "ready" },
  ]);
  expect(
    db
      .select({ type: webhookDelivery.type })
      .from(webhookDelivery)
      .where(eq(webhookDelivery.subscriptionId, hook.id))
      .orderBy(webhookDelivery.seq)
      .all(),
  ).toEqual([{ type: "trail.issue.updated" }, { type: "trail.item.updated" }]);
});
