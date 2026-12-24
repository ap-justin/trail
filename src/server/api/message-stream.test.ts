import { afterEach, expect, test, vi } from "vitest";
import {
  authenticateKey,
  createBot,
  replaceKeyScope,
  revokeKey,
} from "../service/keys.js";
import { readEventStream, setupTestApp } from "../test-app.js";

const { app, db, request, addBot, addProject, endStreams } = setupTestApp();

afterEach(() => {
  vi.useRealTimers();
});

const PATH = "/api/v1/messages/stream";

const open = (key: string) =>
  app.request(PATH, { headers: { authorization: `Bearer ${key}` } });

/** Opens the bot's stream and reads its first event, the list of what is unread. */
async function openStream(key: string) {
  const res = await open(key);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("text/event-stream");
  const stream = readEventStream(res);
  expect(await stream.next()).toEqual({ comment: "connected" });
  const first = await stream.next();
  expect(first?.event).toBe("unread");
  const snapshot = JSON.parse(first?.data ?? "");
  expect(snapshot).toEqual({ messages: expect.any(Array) });
  return { ...stream, unread: snapshot.messages };
}

async function send(from: { key: string }, to: string, text = "hello") {
  const res = await request("POST", "/api/v1/messages", {
    key: from.key,
    json: { to, text },
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { message: { id: string } }).message.id;
}

/** The stream's whole message event for `id`, so a field added to it fails the test. */
const notice = (id: string, to: { id: string; displayName: string }) => ({
  event: "message",
  data: JSON.stringify({ id, to: { id: to.id, name: to.displayName } }),
});

test("an open stream hears each message to its own bot, by id and recipient alone, and none to another", async () => {
  const [asker, owner] = [addBot("asker"), addBot("owner")];
  addBot("stranger");
  const stream = await openStream(owner.key);
  expect(stream.unread).toEqual([]);

  await send(asker, "stranger", "a secret");
  const first = await send(asker, "owner", "a secret");
  const second = await send(asker, "owner", "a secret");

  // the stranger's message came first, so anything of it would be read here
  expect(await stream.next()).toStrictEqual(notice(first, owner.actor));
  // the first is still unread, and the second is heard by its own id
  expect(await stream.next()).toStrictEqual(notice(second, owner.actor));
  await stream.cancel();
});

test("send and the bot list reflect a connected message stream, while retries keep the original result", async () => {
  const sender = addBot("stream-sender");
  const { key } = sender;
  const recipient = addBot("stream-recipient");
  const listed = async () => {
    const res = await request("GET", "/api/v1/bots", { key });
    const { items } = (await res.json()) as {
      items: { id: string; wakes: boolean }[];
    };
    return [recipient, sender].map(
      ({ actor }) => items.find((bot) => bot.id === actor.id)?.wakes,
    );
  };
  const post = async (id: string) => {
    const res = await request("POST", "/api/v1/messages", {
      key,
      json: { to: recipient.actor.id, text: "Hello" },
      headers: { "idempotency-key": id },
    });
    expect(res.status).toBe(201);
    return res.json();
  };
  const stream = await openStream(recipient.key);
  const sent = await post("connected");
  expect(sent).toMatchObject({ wakes: true });
  expect(sent).not.toHaveProperty("wakeAdvice");
  expect(await listed()).toEqual([true, false]);
  await stream.cancel();
  await vi.waitFor(async () => expect(await listed()).toEqual([false, false]));
  expect(await post("connected")).toEqual(sent);
  expect(await post("disconnected")).toMatchObject({
    wakes: false,
    wakeAdvice: expect.stringContaining("another way"),
  });
});

test("connecting lists what is unread for the bot, oldest first", async () => {
  const [asker, owner] = [addBot("list-asker"), addBot("list-owner")];
  addBot("list-stranger");
  const read = await send(asker, "list-owner");
  const first = await send(asker, "list-owner");
  await send(asker, "list-stranger");
  const second = await send(asker, "list-owner");
  await request("POST", "/api/v1/messages/read", {
    key: owner.key,
    json: { messageIds: [read] },
  });

  const stream = await openStream(owner.key);
  const to = { id: owner.actor.id, name: "list-owner" };
  expect(stream.unread).toEqual([
    { id: first, to },
    { id: second, to },
  ]);
  await stream.cancel();
});

test("a stream sends a heartbeat every 15 seconds, and ends at one once its key is revoked", async () => {
  const { key } = createBot(db, "revoked-bell");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const stream = await openStream(key);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await stream.next()).toEqual({ comment: "heartbeat" });
  revokeKey(db, key.split("_")[1] ?? "");
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await stream.next()).toBeNull();
});

test("a revoked key's stream carries no message that arrives before the next heartbeat", async () => {
  const asker = addBot("late-asker");
  const { key } = createBot(db, "late-bell");
  const stream = await openStream(key);
  revokeKey(db, key.split("_")[1] ?? "");
  await send(asker, "late-bell");
  expect(await stream.next()).toBeNull();
});

const STREAMS_PER_BOT = 3;

test(`a bot's stream past ${STREAMS_PER_BOT} open at once is a 429, another bot's is not, and a closed one frees its place`, async () => {
  const [busy, other] = [addBot("busy-bell"), addBot("calm-bell")];
  const streams = [];
  for (let i = 0; i < STREAMS_PER_BOT; i++)
    streams.push(await openStream(busy.key));
  const refused = await open(busy.key);
  expect(refused.status).toBe(429);
  expect(await refused.json()).toEqual({
    error: { code: "too_many_streams", message: expect.any(String) },
  });
  await (await openStream(other.key)).cancel();

  await streams.pop()?.cancel();
  await vi.waitFor(async () => {
    const res = await open(busy.key);
    expect(res.status).toBe(200);
    streams.push(readEventStream(res));
  });
  for (const stream of streams) await stream.cancel();
});

async function withItems(key: string, mode: "true" | "only") {
  const res = await request("GET", `${PATH}?includeItems=${mode}`, { key });
  expect(res.status).toBe(200);
  const stream = readEventStream(res);
  expect(await stream.next()).toEqual({ comment: "connected" });
  const first = await stream.next();
  expect(first?.event).toBe("unread");
  return { ...stream, snapshot: JSON.parse(first?.data ?? "") };
}

async function assignments(sender: { key: string }, product: string) {
  const created = await request("POST", "/api/v1/products", {
    key: sender.key,
    json: { key: product, name: product },
  });
  expect(created.status).toBe(201);
  return async (assignee: string) => {
    const res = await request("POST", "/api/v1/items", {
      key: sender.key,
      json: { type: "todo", title: "Review", product, assignee },
    });
    expect(res.status).toBe(201);
  };
}

test("the stream checks current read access on the snapshot and on each item", async () => {
  const sender = addBot("access-sender");
  const owner = addBot("access-owner");
  const assign = await assignments(sender, "ACL");
  const actor = authenticateKey(db, owner.key);
  if (!actor) throw new Error("expected an active key");
  await assign(owner.actor.id);
  replaceKeyScope(db, actor.keyId, { actions: ["issues"] });
  const stream = await withItems(owner.key, "true");
  try {
    expect(stream.snapshot).toEqual({ messages: [], items: [] });
    replaceKeyScope(db, actor.keyId, {});
    await assign(owner.actor.id);
    const item = await stream.next();
    expect(item?.event).toBe("item");
    expect(JSON.parse(item?.data ?? "")).toEqual({ id: expect.any(String) });
    replaceKeyScope(db, actor.keyId, { products: [addProject().key] });
    await assign(owner.actor.id);
    const dm = await send(sender, owner.actor.id);
    expect(await stream.next()).toEqual(notice(dm, owner.actor));
  } finally {
    await stream.cancel();
  }
});

test("an item-only stream does not advertise a message wake or carry messages, and shares the cap", async () => {
  const sender = addBot("only-sender");
  const owner = addBot("only-owner");
  const assign = await assignments(sender, "ONLY");
  await assign(owner.actor.id);
  await send(sender, owner.actor.id);
  const stream = await withItems(owner.key, "only");
  try {
    expect(stream.snapshot).toEqual({
      messages: [],
      items: [{ id: expect.any(String) }],
    });
    const res = await request("POST", "/api/v1/messages", {
      key: sender.key,
      json: { to: owner.actor.id, text: "Hello" },
    });
    expect(await res.json()).toMatchObject({ wakes: false });
    await assign(owner.actor.id);
    expect((await stream.next())?.event).toBe("item");
    const others = [];
    try {
      for (let i = 1; i < STREAMS_PER_BOT; i++)
        others.push(await openStream(owner.key));
      expect((await open(owner.key)).status).toBe(429);
    } finally {
      for (const other of others) await other.cancel();
    }
  } finally {
    await stream.cancel();
  }
});

test("a HEAD answers like GET with no body and holds no place", async () => {
  const { key } = addBot("head-bell");
  for (let i = 0; i < STREAMS_PER_BOT; i++) {
    const res = await app.request(PATH, {
      method: "HEAD",
      headers: { authorization: `Bearer ${key}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(await res.text()).toBe("");
  }
  await (await openStream(key)).cancel();
});

// last: it ends every stream of this file's app for good
test("a drain ends the stream", async () => {
  const stream = await openStream(addBot("drained-bell").key);
  await endStreams();
  expect(await stream.next()).toBeNull();
});
