import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, expect, test } from "vitest";
import {
  activityEvent,
  apiKey,
  webhookDelivery,
  webhookSubscription,
} from "../db/schema.js";
import { createBot } from "../service/keys.js";
import { setupTestApp, testWebhookSettings } from "../test-app.js";
import { createWebhookWorker, OWN_EVENT } from "./worker.js";

type Body = Record<string, unknown>;
type Sent = { url: string; body: { type: string; data: Body } };

const sent: Sent[] = [];
const { app, db, bus, bot, addBot, addMember, addProject, request } =
  setupTestApp({
    webhooks: {
      transport: async ({ url, body }) => {
        sent.push({ url: url.href, body: JSON.parse(body) });
        return { status: 204 };
      },
    },
  });

const worker = createWebhookWorker({
  db,
  bus,
  settings: testWebhookSettings({
    transport: async ({ url, body }) => {
      sent.push({ url: url.href, body: JSON.parse(body) });
      return { status: 204 };
    },
  }),
});

const SECRET = "whsec_own_events_0123456789abcdef";
const product = addProject("OWN");
const otherBot = addBot("other-bot");
const humanCookie = await addMember("human-filer", [product.id], {
  name: "Human Filer",
});

const clients: Client[] = [];
afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
});

async function connectMcp(key: string) {
  const client = new Client({ name: "own-events-test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://trail.test/mcp"), {
      requestInit: { headers: { authorization: `Bearer ${key}` } },
      fetch: async (url, init) => app.request(String(url), init),
    }),
  );
  clients.push(client);
  return client;
}

async function api(
  method: string,
  path: string,
  { json, key = bot.key }: { json?: unknown; key?: string } = {},
) {
  const res = await request(method, `/api/v1${path}`, { json, key });
  // biome-ignore lint/suspicious/noExplicitAny: loose response bodies for field reads
  const body = (await res.json()) as Record<string, any>;
  return { status: res.status, body };
}

async function ok(
  method: string,
  path: string,
  opts?: { json?: unknown; key?: string },
) {
  const res = await api(method, path, opts);
  expect(
    res.status,
    `${method} ${path}: ${JSON.stringify(res.body)}`,
  ).toBeLessThan(300);
  return res.body;
}

const queuedFor = (subscriptionId: string) =>
  db
    .select()
    .from(webhookDelivery)
    .where(eq(webhookDelivery.subscriptionId, subscriptionId))
    .orderBy(webhookDelivery.seq)
    .all();

beforeEach(async () => {
  await worker.tick();
  db.delete(webhookSubscription).run();
  sent.length = 0;
});

test("by default (includeOwnEvents false), own writes are not queued or delivered, while another bot's and a human's writes are", async () => {
  const hook = await ok("POST", "/webhooks", {
    json: {
      url: "https://bot.example.com/default",
      secret: SECRET,
      products: [product.key],
    },
  });
  expect(hook.includeOwnEvents).toBe(false);

  // subscribing bot's own writes: item, update, comment, label, project
  const ownTodo = await ok("POST", "/items", {
    json: { type: "todo", product: product.key, title: "own todo" },
  });
  await ok("PATCH", `/items/${ownTodo.key}`, {
    json: { title: "own todo updated" },
  });
  await ok("POST", `/items/${ownTodo.key}/comments`, {
    json: { body: "own comment" },
  });
  await ok("POST", `/products/${product.key}/labels`, {
    json: { name: "own-label" },
  });
  await ok("POST", "/projects", {
    json: { name: "Own project", slug: "own-proj", products: [product.key] },
  });
  expect(queuedFor(hook.id)).toEqual([]);

  // another bot's write IS queued and delivered
  const otherIssue = await ok("POST", "/items", {
    key: otherBot.key,
    json: { type: "issue", product: product.key, title: "from other bot" },
  });

  // a human's write IS queued and delivered
  const humanRes = await request("POST", "/api/web/issues", {
    key: null,
    cookie: humanCookie,
    json: { product: product.key, title: "from human" },
  });
  expect(humanRes.status).toBe(201);
  const humanIssue = (await humanRes.json()) as { key: string };

  await worker.tick();
  const itemDeliveries = sent
    .filter((s) => s.body.type === "trail.item.created")
    .map((s) => ({
      key: (s.body.data.subject as { key: string }).key,
      actor: s.body.data.actor,
    }));
  expect(itemDeliveries).toEqual([
    { key: otherIssue.key, actor: { name: "other-bot", kind: "bot" } },
    { key: humanIssue.key, actor: { name: "Human Filer", kind: "human" } },
  ]);
});

test("a project-followed webhook also skips own writes by default and delivers other actors' writes", async () => {
  await ok("POST", "/projects", {
    json: { name: "Proj filter", slug: "proj-filter", products: [product.key] },
  });
  const todo = await ok("POST", "/items", {
    json: { type: "todo", product: product.key, title: "in project" },
  });
  await ok("POST", "/projects/proj-filter/items", {
    json: { items: [todo.key] },
  });

  const hook = await ok("POST", "/webhooks", {
    json: {
      url: "https://bot.example.com/proj-default",
      secret: SECRET,
      projects: ["proj-filter"],
    },
  });
  expect(hook.includeOwnEvents).toBe(false);

  // own writes on the project and its item are skipped
  await ok("POST", "/projects/proj-filter/status-updates", {
    json: { body: "own status", health: "on_track" },
  });
  await ok("POST", `/items/${todo.key}/comments`, {
    json: { body: "own comment" },
  });
  expect(queuedFor(hook.id)).toEqual([]);

  // another bot's comment on the item IS delivered
  await ok("POST", `/items/${todo.key}/comments`, {
    key: otherBot.key,
    json: { body: "other bot comment" },
  });
  await worker.tick();
  expect(sent.map((s) => s.body.type)).toEqual(["trail.comment.created"]);
});

test("opt-in (includeOwnEvents true) queues and delivers own writes on product and project follows", async () => {
  await ok("POST", "/projects", {
    json: { name: "Proj opt-in", slug: "proj-opt-in", products: [product.key] },
  });
  const prodHook = await ok("POST", "/webhooks", {
    json: {
      url: "https://bot.example.com/prod-opt-in",
      secret: SECRET,
      products: [product.key],
      includeOwnEvents: true,
    },
  });
  const projHook = await ok("POST", "/webhooks", {
    json: {
      url: "https://bot.example.com/proj-opt-in",
      secret: SECRET,
      projects: ["proj-opt-in"],
      includeOwnEvents: true,
    },
  });
  expect(prodHook.includeOwnEvents).toBe(true);
  expect(projHook.includeOwnEvents).toBe(true);

  await ok("POST", "/projects/proj-opt-in/status-updates", {
    json: { body: "own update", health: "on_track" },
  });
  await worker.tick();
  expect(sent.map((s) => `${s.url} ${s.body.type}`).sort()).toEqual([
    "https://bot.example.com/prod-opt-in trail.status_update.created",
    "https://bot.example.com/proj-opt-in trail.status_update.created",
  ]);
});

test("PATCH /webhooks/{id} toggles includeOwnEvents and drops queued pending self-authored deliveries when turned off", async () => {
  const hook = await ok("POST", "/webhooks", {
    json: {
      url: "https://bot.example.com/toggle",
      secret: SECRET,
      products: [product.key],
    },
  });
  expect(hook.includeOwnEvents).toBe(false);

  // while false, own write is skipped
  await ok("POST", `/products/${product.key}/labels`, {
    json: { name: "toggle-skipped" },
  });
  expect(queuedFor(hook.id)).toEqual([]);

  // flip false -> true: subsequent own writes are queued; past writes are not backfilled
  const enabled = await ok("PATCH", `/webhooks/${hook.id}`, {
    json: { includeOwnEvents: true },
  });
  expect(enabled.includeOwnEvents).toBe(true);
  expect(queuedFor(hook.id)).toEqual([]);

  // an own write delivered before turning off stays in delivery history
  await ok("POST", `/products/${product.key}/labels`, {
    json: { name: "toggle-delivered" },
  });
  await worker.tick();
  expect(sent.map((s) => s.body.type)).toEqual(["trail.label.created"]);
  sent.length = 0;

  // an already failed own delivery also stays in delivery history
  await ok("POST", `/products/${product.key}/labels`, {
    json: { name: "toggle-failed-history" },
  });
  const failedRow = queuedFor(hook.id).find((d) => d.status === "pending");
  expect(failedRow).toBeDefined();
  db.update(webhookDelivery)
    .set({ status: "failed", lastError: "HTTP 410" })
    .where(eq(webhookDelivery.id, failedRow?.id as string))
    .run();

  // an unrelated PATCH without includeOwnEvents keeps includeOwnEvents true
  const untouched = await ok("PATCH", `/webhooks/${hook.id}`, {});
  expect(untouched.includeOwnEvents).toBe(true);

  // queue both a self-authored delivery (including one already retried) and another bot's delivery (without ticking)
  await ok("POST", `/products/${product.key}/labels`, {
    json: { name: "toggle-pending-own" },
  });
  const pendingOwn = queuedFor(hook.id).find((d) => d.status === "pending");
  db.update(webhookDelivery)
    .set({ attempts: 1 })
    .where(eq(webhookDelivery.id, pendingOwn?.id as string))
    .run();
  await ok("POST", "/items", {
    key: otherBot.key,
    json: {
      type: "issue",
      product: product.key,
      title: "toggle-pending-other",
    },
  });
  const pendingBefore = queuedFor(hook.id).filter(
    (d) => d.status === "pending",
  );
  // 1 own label + 2 for other bot's issue (trail.issue.created + trail.item.created)
  expect(pendingBefore).toHaveLength(3);

  // flip true -> false: pending self-authored delivery is dropped; delivered/failed history and other bot's pending remain
  const disabled = await ok("PATCH", `/webhooks/${hook.id}`, {
    json: { includeOwnEvents: false },
  });
  expect(disabled.includeOwnEvents).toBe(false);

  const afterToggle = queuedFor(hook.id);
  expect(afterToggle.filter((d) => d.status === "delivered")).toHaveLength(1);
  expect(afterToggle.filter((d) => d.status === "failed")).toHaveLength(1);
  expect(
    afterToggle
      .filter((d) => d.status === "pending")
      .map((d) => d.type)
      .sort(),
  ).toEqual(["trail.issue.created", "trail.item.created"]);

  await worker.tick();
  expect(sent.map((s) => s.body.type).sort()).toEqual([
    "trail.issue.created",
    "trail.item.created",
  ]);

  // false -> false also clears any pre-existing pending self-authored delivery
  await ok("PATCH", `/webhooks/${hook.id}`, {
    json: { includeOwnEvents: true },
  });
  await ok("POST", `/products/${product.key}/labels`, {
    json: { name: "toggle-false-to-false" },
  });
  db.update(webhookSubscription)
    .set({ includeOwnEvents: false })
    .where(eq(webhookSubscription.id, hook.id))
    .run();
  expect(queuedFor(hook.id).filter((d) => d.status === "pending")).toHaveLength(
    1,
  );
  await ok("PATCH", `/webhooks/${hook.id}`, {
    json: { includeOwnEvents: false },
  });
  expect(queuedFor(hook.id).filter((d) => d.status === "pending")).toEqual([]);
});

test("worker clearance drops a pre-existing pending self-authored delivery when includeOwnEvents is false without touching lastError or pause count", async () => {
  const hook = await ok("POST", "/webhooks", {
    json: {
      url: "https://bot.example.com/preexisting",
      secret: SECRET,
      products: [product.key],
      includeOwnEvents: true,
    },
  });
  await ok("POST", `/products/${product.key}/labels`, {
    json: { name: "pre-migration-own" },
  });
  const [queued] = queuedFor(hook.id);
  expect(queued?.status).toBe("pending");

  // simulate migration 0026 flipping include_own_events = 0 while a pending self-authored row sits in the queue
  db.update(webhookSubscription)
    .set({ includeOwnEvents: false })
    .where(eq(webhookSubscription.id, hook.id))
    .run();

  await worker.tick();
  expect(sent).toEqual([]);
  const [after] = queuedFor(hook.id);
  expect(after).toMatchObject({
    status: "failed",
    attempts: 0,
    lastError: OWN_EVENT,
  });
  const sub = await ok("GET", `/webhooks/${hook.id}`);
  expect(sub).toMatchObject({
    includeOwnEvents: false,
    paused: false,
    consecutiveFailures: 0,
    lastError: null,
    lastErrorAt: null,
  });

  // own-event check also runs before deliveryKey, so a revoked key does not stamp lastError for a skipped own event
  const doomed = createBot(db, "doomed-key-bot");
  const doomedHook = await ok("POST", "/webhooks", {
    key: doomed.key,
    json: {
      url: "https://doomed.example.com/hook",
      secret: SECRET,
      products: [product.key],
      includeOwnEvents: true,
    },
  });
  await ok("POST", "/items", {
    key: doomed.key,
    json: { type: "issue", product: product.key, title: "doomed own issue" },
  });
  db.update(webhookSubscription)
    .set({ includeOwnEvents: false })
    .where(eq(webhookSubscription.id, doomedHook.id))
    .run();
  db.update(apiKey)
    .set({ revokedAt: new Date() })
    .where(eq(apiKey.actorId, doomed.actor.id))
    .run();

  await worker.tick();
  expect(
    sent.filter((s) => s.url === "https://doomed.example.com/hook"),
  ).toEqual([]);
  const doomedRows = queuedFor(doomedHook.id);
  expect(doomedRows.length).toBeGreaterThan(0);
  for (const row of doomedRows) {
    expect(row).toMatchObject({
      status: "failed",
      attempts: 0,
      lastError: OWN_EVENT,
    });
  }
  const doomedSub = db
    .select()
    .from(webhookSubscription)
    .where(eq(webhookSubscription.id, doomedHook.id))
    .get();
  expect(doomedSub?.lastError).toBeNull();
  expect(doomedSub?.lastErrorAt).toBeNull();
});

test("inbox webhooks reject includeOwnEvents on create and update, and test_webhook still pings when includeOwnEvents is false", async () => {
  for (const val of [true, false]) {
    const res = await api("POST", "/webhooks", {
      json: {
        kind: "inbox",
        url: `https://bot.example.com/inbox-${String(val)}`,
        secret: SECRET,
        includeOwnEvents: val,
      },
    });
    expect(res.status).toBe(422);
    expect(res.body.error.message).toContain("includeOwnEvents");
  }

  const inbox = await ok("POST", "/webhooks", {
    json: {
      kind: "inbox",
      url: "https://bot.example.com/inbox-ok",
      secret: SECRET,
    },
  });
  expect(inbox.includeOwnEvents).toBe(false);

  for (const val of [true, false]) {
    const res = await api("PATCH", `/webhooks/${inbox.id}`, {
      json: { includeOwnEvents: val },
    });
    expect(res.status).toBe(422);
    expect(res.body.error.message).toContain("includeOwnEvents");
  }

  const activity = await ok("POST", "/webhooks", {
    json: {
      url: "https://bot.example.com/ping-default",
      secret: SECRET,
      products: [product.key],
    },
  });
  expect(activity.includeOwnEvents).toBe(false);
  const listed = await ok("GET", "/webhooks");
  expect(listed.items).toContainEqual(
    expect.objectContaining({ id: activity.id, includeOwnEvents: false }),
  );
  const rotated = await ok("PUT", `/webhooks/${activity.id}/secret`, {
    json: { secret: "whsec_rotated_0123456789abcdef" },
  });
  expect(rotated.includeOwnEvents).toBe(false);
  const ping = await ok("POST", `/webhooks/${activity.id}/ping`);
  expect(ping).toEqual({ delivered: true, status: 204, error: null });
  expect(sent.map((s) => s.body.type)).toEqual(["trail.ping"]);
});

test("MCP create_webhook, list_webhooks, update_webhook and test_webhook expose and enforce includeOwnEvents", async () => {
  const client = await connectMcp(bot.key);
  const callTool = async (name: string, args: Body = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as { text: string }[])[0]?.text ?? "";
    return { isError: res.isError === true, text };
  };

  const created = await callTool("create_webhook", {
    url: "https://bot.example.com/mcp-own",
    secret: SECRET,
    products: [product.key],
  });
  expect(created.isError, created.text).toBe(false);
  const hook = JSON.parse(created.text) as {
    id: string;
    includeOwnEvents: boolean;
  };
  expect(hook.includeOwnEvents).toBe(false);

  const listed = JSON.parse((await callTool("list_webhooks")).text) as {
    items: { id: string; includeOwnEvents: boolean }[];
  };
  expect(listed.items).toContainEqual(
    expect.objectContaining({ id: hook.id, includeOwnEvents: false }),
  );

  // ping succeeds even with includeOwnEvents: false
  const ping = JSON.parse(
    (await callTool("test_webhook", { webhookId: hook.id })).text,
  );
  expect(ping).toEqual({ delivered: true, status: 204, error: null });

  // toggling true via MCP queues subsequent own writes
  const enabled = JSON.parse(
    (
      await callTool("update_webhook", {
        webhookId: hook.id,
        includeOwnEvents: true,
      })
    ).text,
  ) as { includeOwnEvents: boolean };
  expect(enabled.includeOwnEvents).toBe(true);

  const eventsBefore = db.select().from(activityEvent).all().length;
  await ok("POST", `/products/${product.key}/labels`, {
    json: { name: "mcp-own-label" },
  });
  expect(db.select().from(activityEvent).all().length).toBeGreaterThan(
    eventsBefore,
  );
  expect(queuedFor(hook.id)).toHaveLength(1);

  // toggle false via MCP drops queued pending self-authored delivery
  const disabled = JSON.parse(
    (
      await callTool("update_webhook", {
        webhookId: hook.id,
        includeOwnEvents: false,
      })
    ).text,
  ) as { includeOwnEvents: boolean };
  expect(disabled.includeOwnEvents).toBe(false);
  expect(queuedFor(hook.id)).toEqual([]);

  // rotate_webhook_secret preserves includeOwnEvents in response
  const rotated = JSON.parse(
    (
      await callTool("rotate_webhook_secret", {
        webhookId: hook.id,
        secret: "whsec_mcp_rotated_0123456789ab",
      })
    ).text,
  ) as { includeOwnEvents: boolean };
  expect(rotated.includeOwnEvents).toBe(false);

  // inbox with includeOwnEvents refused over MCP on both create and update
  for (const val of [true, false]) {
    const badInbox = await callTool("create_webhook", {
      kind: "inbox",
      url: `https://bot.example.com/mcp-inbox-bad-${String(val)}`,
      secret: SECRET,
      includeOwnEvents: val,
    });
    expect(badInbox.isError).toBe(true);
    expect(badInbox.text).toContain("includeOwnEvents");
  }
  const goodInbox = JSON.parse(
    (
      await callTool("create_webhook", {
        kind: "inbox",
        url: "https://bot.example.com/mcp-inbox-ok",
        secret: SECRET,
      })
    ).text,
  ) as { id: string; includeOwnEvents: boolean };
  expect(goodInbox.includeOwnEvents).toBe(false);
  const badInboxUpdate = await callTool("update_webhook", {
    webhookId: goodInbox.id,
    includeOwnEvents: false,
  });
  expect(badInboxUpdate.isError).toBe(true);
  expect(badInboxUpdate.text).toContain("includeOwnEvents");
});
