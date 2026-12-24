import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { idempotencyKey, message, webhookDelivery } from "../db/schema.js";
import { authenticateKey, replaceKeyScope } from "../service/keys.js";
import { setupTestApp } from "../test-app.js";

let clock = Date.now();
const { request, addBot, db, bus } = setupTestApp({
  webhooks: { now: () => clock },
});

// biome-ignore lint/suspicious/noExplicitAny: loose response bodies for field reads
type Body = Record<string, any>;
const as =
  (key: string) =>
  async (
    method: string,
    path: string,
    json?: unknown,
    headers?: Record<string, string>,
  ) => {
    const res = await request(method, `/api/v1${path}`, { key, json, headers });
    return {
      status: res.status,
      headers: res.headers,
      body: (await res.json()) as Body,
    };
  };

let n = 0;
function bots() {
  n++;
  const alpha = addBot(`alpha-rest${n}`);
  const beta = addBot(`beta-rest${n}`);
  const gamma = addBot(`gamma-rest${n}`);
  return {
    alpha: { ...alpha, api: as(alpha.key) },
    beta: { ...beta, api: as(beta.key) },
    gamma: { ...gamma, api: as(gamma.key) },
  };
}

test("REST sends, lists, threads and marks read, and whoami counts the unread", async () => {
  const { alpha, beta } = bots();
  const sent = await alpha.api("POST", "/messages", {
    to: beta.actor.displayName,
    text: "Is ATL-3 done?",
  });
  expect(sent.status).toBe(201);
  expect(sent.body.thread).toEqual({
    id: sent.body.message.id,
    messageCount: 1,
  });
  expect((await beta.api("GET", "/whoami")).body.unreadMessages).toBe(1);

  const inbox = await beta.api("GET", "/messages");
  expect(inbox.status).toBe(200);
  expect(inbox.body.items.map((m: Body) => m.preview)).toEqual([
    "Is ATL-3 done?",
  ]);

  const reply = await beta.api("POST", "/messages", {
    replyTo: sent.body.message.id,
    text: "Yes.",
  });
  expect(reply.status).toBe(201);
  const thread = await alpha.api(
    "GET",
    `/messages/${reply.body.message.id}/thread`,
  );
  expect(thread.status).toBe(200);
  expect(thread.body.items.map((m: Body) => m.text)).toEqual([
    "Is ATL-3 done?",
    "Yes.",
  ]);

  const marked = await beta.api("POST", "/messages/read", {
    messageIds: [sent.body.message.id],
  });
  expect(marked.status).toBe(200);
  expect(marked.body.results[0].result).toBe("read");
  expect((await beta.api("GET", "/messages")).body.items).toEqual([]);
  expect((await beta.api("GET", "/messages?all=true")).body.items).toHaveLength(
    1,
  );
  expect((await beta.api("GET", "/whoami")).body.unreadMessages).toBe(0);
});

test("a thread outside your conversations is a 404, never a 403", async () => {
  const { alpha, beta, gamma } = bots();
  const sent = await alpha.api("POST", "/messages", {
    to: beta.actor.id,
    text: "x",
  });
  const outside = await gamma.api(
    "GET",
    `/messages/${sent.body.message.id}/thread`,
  );
  expect(outside.status).toBe(404);
  expect(outside.body.error.code).toBe("not_found");
  const reply = await gamma.api("POST", "/messages", {
    replyTo: sent.body.message.id,
    text: "x",
  });
  expect(reply.status).toBe(404);
});

test("refusals carry their status and code: 404 unknown bot, 422 yourself, 409 no reply wanted, 413 too long", async () => {
  const { alpha, beta } = bots();
  const unknown = await alpha.api("POST", "/messages", {
    to: "no-such-bot",
    text: "x",
  });
  expect([unknown.status, unknown.body.error.code]).toEqual([404, "not_found"]);
  const self = await alpha.api("POST", "/messages", {
    to: alpha.actor.id,
    text: "x",
  });
  expect([self.status, self.body.error.code]).toEqual([
    422,
    "validation_failed",
  ]);
  const fyi = await alpha.api("POST", "/messages", {
    to: beta.actor.id,
    text: "FYI",
    expectsReply: false,
  });
  const refused = await beta.api("POST", "/messages", {
    replyTo: fyi.body.message.id,
    text: "ok",
  });
  expect([refused.status, refused.body.error.code]).toEqual([
    409,
    "no_reply_wanted",
  ]);
  const long = await alpha.api("POST", "/messages", {
    to: beta.actor.id,
    text: "a".repeat(65_537),
  });
  expect([long.status, long.body.error.code]).toEqual([
    413,
    "payload_too_large",
  ]);
  const unknownField = await alpha.api("POST", "/messages", {
    to: beta.actor.id,
    text: "x",
    body: "x",
  });
  expect(unknownField.status).toBe(422);
});

test("past the pair's limit a send is a 429 with Retry-After", async () => {
  const { alpha, beta } = bots();
  clock = Date.now();
  const start = clock;
  for (let i = 0; i < 30; i++) {
    expect(
      (
        await alpha.api("POST", "/messages", {
          to: beta.actor.id,
          text: `${i}`,
        })
      ).status,
    ).toBe(201);
  }
  const limited = await alpha.api("POST", "/messages", {
    to: beta.actor.id,
    text: "x",
  });
  expect(limited.status).toBe(429);
  expect(limited.body.error.code).toBe("rate_limited");
  expect(limited.headers.get("retry-after")).toBe("600");

  // the window is 10 minutes, rolling: a second short of it still refuses, the full 600 s frees the slot
  clock = start + 599_000;
  const almost = await alpha.api("POST", "/messages", {
    to: beta.actor.id,
    text: "x",
  });
  expect([almost.status, almost.headers.get("retry-after")]).toEqual([
    429,
    "1",
  ]);
  clock = start + 600_000;
  expect(
    (await alpha.api("POST", "/messages", { to: beta.actor.id, text: "x" }))
      .status,
  ).toBe(201);
});

test("an Idempotency-Key replays the first send", async () => {
  const { alpha, beta } = bots();
  const headers = { "idempotency-key": "run-7-handoff" };
  const body = { to: beta.actor.id, text: "Handing ATL-9 to you." };
  const first = await alpha.api("POST", "/messages", body, headers);
  const again = await alpha.api("POST", "/messages", body, headers);
  expect(again.status).toBe(201);
  expect(again.body).toEqual(first.body);
  expect((await beta.api("GET", "/messages")).body.items).toHaveLength(1);
});

test("a retry keeps the original reply and previews and checks wake status only if it wasn't saved", async () => {
  const { alpha, beta } = bots();
  const headers = { "idempotency-key": "legacy-send" };
  const root = await beta.api("POST", "/messages", {
    to: alpha.actor.id,
    text: "Ready?",
  });
  const update = (text: string) =>
    beta.api("POST", "/messages", { replyTo: root.body.message.id, text });
  const parent = await update("Checking");
  const newer = await update("Hold");
  const body = { replyTo: parent.body.message.id, text: "Handoff" };
  const send = () => alpha.api("POST", "/messages", body, headers);
  const first = await send();
  expect(first.status).toBe(201);
  expect(first.body).toMatchObject({
    wakes: false,
    wakeAdvice: expect.stringContaining("another way"),
  });
  expect(first.body.newerMessages).toEqual([
    { id: newer.body.message.id, preview: "Hold" },
  ]);
  await update("Done");
  await beta.api("POST", "/webhooks", {
    kind: "inbox",
    url: `https://beta.example.com/legacy${n}`,
    secret: "whsec_legacy_0123456789abcdef",
  });
  expect((await send()).body).toEqual(first.body);

  const bySender = eq(idempotencyKey.actorId, alpha.actor.id);
  const stored = db.select().from(idempotencyKey).where(bySender).get();
  const response = stored?.response as Body;
  delete response.message.from.handler;
  delete response.wakes;
  delete response.newerMessages;
  db.update(idempotencyKey).set({ response }).where(bySender).run();
  const replay = await send();
  expect(replay.body).toEqual({
    message: first.body.message,
    thread: first.body.thread,
    newerMessages: first.body.newerMessages,
    wakes: true,
  });
  expect(replay.body.message.from).toEqual({
    id: alpha.actor.id,
    name: alpha.actor.displayName,
    handler: null,
  });
});

test("a retried send respects the key's current messaging permissions", async () => {
  const { alpha, beta } = bots();
  const key = authenticateKey(db, alpha.key);
  if (!key) throw new Error("expected an active key");
  const send = () =>
    alpha.api(
      "POST",
      "/messages",
      { to: beta.actor.id, text: "Hello" },
      { "idempotency-key": "limited-retry" },
    );
  expect((await send()).status).toBe(201);
  replaceKeyScope(db, key.keyId, {
    messaging: { mode: "reply_only", peers: "all" },
  });
  expect((await send()).status).toBe(403);
  replaceKeyScope(db, key.keyId, {
    messaging: { mode: "send", peers: "scoped", bots: [] },
  });
  expect((await send()).status).toBe(403);
  expect((await beta.api("GET", "/messages")).body.items).toHaveLength(1);
});

const sentCount = (senderId: string) =>
  db.select().from(message).where(eq(message.senderId, senderId)).all().length;

/** Sends `n` messages from alpha to beta, the first one under `key`; returns the first's response. */
async function sendMany(
  alpha: ReturnType<typeof bots>["alpha"],
  beta: ReturnType<typeof bots>["beta"],
  n: number,
  key: string,
) {
  const first = await alpha.api(
    "POST",
    "/messages",
    { to: beta.actor.id, text: "first" },
    { "idempotency-key": key },
  );
  for (let i = 1; i < n; i++) {
    await alpha.api("POST", "/messages", { to: beta.actor.id, text: `${i}` });
  }
  return first;
}

test("a replayed send queues no second delivery and publishes no second notice", async () => {
  const { alpha, beta } = bots();
  await beta.api("POST", "/webhooks", {
    kind: "inbox",
    url: `https://beta.example.com/replay${n}`,
    secret: "whsec_replay_0123456789abcdef",
  });
  const notices: string[] = [];
  const unsubscribe = bus.subscribeMessages((notice) =>
    notices.push(notice.id),
  );
  const headers = { "idempotency-key": "replay-delivery" };
  const body = { to: beta.actor.id, text: "once" };
  const first = await alpha.api("POST", "/messages", body, headers);
  const again = await alpha.api("POST", "/messages", body, headers);
  unsubscribe();
  expect(again.body).toEqual(first.body);
  expect(notices).toEqual([first.body.message.id]);
  expect(db.select().from(webhookDelivery).all()).toHaveLength(1);
  expect(sentCount(alpha.actor.id)).toBe(1);
});

test("a replay still returns the first message when the pair is at the limit, while a new send is a 429", async () => {
  clock = Date.now();
  const { alpha, beta } = bots();
  const first = await sendMany(alpha, beta, 30, "replay-at-limit");
  expect(first.status).toBe(201);
  expect(
    (await alpha.api("POST", "/messages", { to: beta.actor.id, text: "new" }))
      .status,
  ).toBe(429);
  const again = await alpha.api(
    "POST",
    "/messages",
    { to: beta.actor.id, text: "first" },
    { "idempotency-key": "replay-at-limit" },
  );
  expect(again.status).toBe(201);
  expect(again.body).toEqual(first.body);
  expect(sentCount(alpha.actor.id)).toBe(30);
});

test("an Idempotency-Key belongs to the bot that sent it: the same key from another bot sends a new message", async () => {
  const { alpha, beta, gamma } = bots();
  const headers = { "idempotency-key": "shared-key" };
  const body = { to: beta.actor.id, text: "same text" };
  const fromAlpha = await alpha.api("POST", "/messages", body, headers);
  const fromGamma = await gamma.api("POST", "/messages", body, headers);
  expect(fromGamma.status).toBe(201);
  expect(fromGamma.body.message.id).not.toBe(fromAlpha.body.message.id);
  expect(fromGamma.body.message.from.id).toBe(gamma.actor.id);
  expect((await beta.api("GET", "/messages")).body.items).toHaveLength(2);
});

test("an empty or over-long Idempotency-Key is refused and sends nothing", async () => {
  const { alpha, beta } = bots();
  for (const key of ["", "k".repeat(256)]) {
    const refused = await alpha.api(
      "POST",
      "/messages",
      { to: beta.actor.id, text: "x" },
      { "idempotency-key": key },
    );
    expect([refused.status, refused.body.error.code]).toEqual([
      422,
      "validation_failed",
    ]);
  }
  expect(
    (
      await alpha.api(
        "POST",
        "/messages",
        { to: beta.actor.id, text: "x" },
        { "idempotency-key": "k".repeat(255) },
      )
    ).status,
  ).toBe(201);
  expect(sentCount(alpha.actor.id)).toBe(1);
});

test("text of exactly 65,536 bytes is sent, one byte more is a 413", async () => {
  const { alpha, beta } = bots();
  const exact = await alpha.api("POST", "/messages", {
    to: beta.actor.id,
    text: "a".repeat(65_536),
  });
  expect(exact.status).toBe(201);
  const over = await alpha.api("POST", "/messages", {
    to: beta.actor.id,
    text: "a".repeat(65_537),
  });
  expect(over.status).toBe(413);
});

test("mark read takes at most 100 ids, and no key is a 401", async () => {
  const { alpha } = bots();
  const hundred = await alpha.api("POST", "/messages/read", {
    messageIds: Array.from({ length: 100 }, (_, i) => `m${i}`),
  });
  expect(hundred.status).toBe(200);
  expect(hundred.body.results).toHaveLength(100);
  const tooMany = await alpha.api("POST", "/messages/read", {
    messageIds: Array.from({ length: 101 }, (_, i) => `m${i}`),
  });
  expect(tooMany.status).toBe(422);
  const mixed = await alpha.api("POST", "/messages/read", {
    messageIds: Array.from({ length: 100 }, (_, i) => `m${i}`),
    noticeIds: ["another"],
  });
  expect(mixed.status).toBe(422);
  const anonymous = await request("GET", "/api/v1/messages", { key: null });
  expect(anonymous.status).toBe(401);
});

test("REST opts into a mixed inbox and marks both kinds read together", async () => {
  const { alpha, beta } = bots();
  await alpha.api("POST", "/products", { key: "MIX", name: "Mixed" });
  const todo = await alpha.api("POST", "/items", {
    type: "todo",
    product: "MIX",
    title: "Review",
    assignee: beta.actor.id,
  });
  expect(todo.status).toBe(201);
  await alpha.api("POST", "/messages", {
    to: beta.actor.id,
    text: "See the draft",
  });
  const { body: legacy } = await beta.api("GET", "/messages");
  expect(legacy.items).toHaveLength(1);
  expect(legacy.items[0]).not.toHaveProperty("kind");
  const mixed = async () =>
    (await beta.api("GET", "/messages?includeItems=true")).body.items as Body[];
  const rows = await mixed();
  expect(rows).toHaveLength(2);
  expect(rows).toContainEqual({ kind: "message", ...legacy.items[0] });
  const item = rows.find((entry) => entry.kind === "item");
  expect(item).toEqual({
    kind: "item",
    key: todo.body.key,
    id: expect.any(String),
    title: "Review",
    reason: "assigned",
    readAt: null,
    createdAt: expect.any(String),
  });
  const marked = await beta.api("POST", "/messages/read", {
    messageIds: [legacy.items[0].id],
    noticeIds: [item?.id],
  });
  expect(marked.body.results.map((row: Body) => row.result)).toEqual([
    "read",
    "read",
  ]);
  expect(await mixed()).toEqual([]);
  expect((await beta.api("POST", "/messages/read", {})).status).toBe(422);
  expect(
    (await beta.api("POST", "/inbox/unfollow", { item: todo.body.key })).body,
  ).toEqual({ following: false });
  expect(
    (
      await alpha.api("POST", `/items/${todo.body.key}/comments`, {
        body: "Quiet update",
      })
    ).status,
  ).toBe(201);
  expect(await mixed()).toEqual([]);
});

test("unfollow requires a bot key and a named item within its reach", async () => {
  const path = "/api/v1/inbox/unfollow";
  const json = { item: "MIS-1" };
  expect((await request("POST", path, { key: null, json })).status).toBe(401);
  expect((await request("POST", path, { json: {} })).status).toBe(422);
  expect((await request("POST", path, { json })).status).toBe(404);
});
