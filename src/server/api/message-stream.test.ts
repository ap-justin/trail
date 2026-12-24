import { afterEach, expect, test, vi } from "vitest";
import { createBot, revokeKey } from "../service/keys.js";
import { readEventStream, setupTestApp } from "../test-app.js";

const { app, db, request, addBot, endStreams } = setupTestApp();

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
  return { ...stream, unread: JSON.parse(first?.data ?? "").messages };
}

async function send(from: { key: string }, to: string, text = "hello") {
  const res = await request("POST", "/api/v1/messages", {
    key: from.key,
    json: { to, text },
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { message: { id: string } }).message.id;
}

const name = (bot: { key: string }, doorbell: string) =>
  request("PUT", "/api/v1/me/doorbell", {
    key: bot.key,
    json: { bot: doorbell },
  });

/** The stream's whole message event for `id`, so a field added to it fails the test. */
const notice = (id: string, to: { id: string; displayName: string }) => ({
  event: "message",
  data: JSON.stringify({ id, to: { id: to.id, name: to.displayName } }),
});

test("a doorbell hears of a message to a bot that named it, by id and recipient alone, and of none to a bot that didn't", async () => {
  const [asker, bell] = [addBot("asker"), addBot("bell")];
  const opted = addBot("opted");
  addBot("stranger");
  await name(opted, "bell");
  const stream = await openStream(bell.key);
  expect(stream.unread).toEqual([]);

  await send(asker, "stranger", "a secret");
  const first = await send(asker, "opted", "a secret");
  const second = await send(asker, "opted", "a secret");

  // the stranger's message came first, so anything of it would be read here
  expect(await stream.next()).toStrictEqual(notice(first, opted.actor));
  // the first is still unread, and the second is heard by its own id
  expect(await stream.next()).toStrictEqual(notice(second, opted.actor));
  await stream.cancel();
});

test("send and the bot list reflect a connected message stream, while retries keep the original result", async () => {
  const sender = addBot("stream-sender");
  const { key } = sender;
  const recipient = addBot("stream-recipient");
  const forwarded = addBot("stream-forwarded");
  await name(forwarded, recipient.actor.id);
  const listed = async () => {
    const res = await request("GET", "/api/v1/bots", { key });
    const { items } = (await res.json()) as {
      items: { id: string; wakes: boolean }[];
    };
    return [recipient, forwarded, sender].map(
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
  expect(await listed()).toEqual([true, true, false]);
  await stream.cancel();
  await vi.waitFor(async () =>
    expect(await listed()).toEqual([false, false, false]),
  );
  expect(await post("connected")).toEqual(sent);
  expect(await post("disconnected")).toMatchObject({
    wakes: false,
    wakeAdvice: expect.stringContaining("another way"),
  });
});

test("connecting lists what is unread, oldest first, for the bot and those that named it", async () => {
  const [asker, bell] = [addBot("list-asker"), addBot("list-bell")];
  const [opted, stranger] = [addBot("list-opted"), addBot("list-stranger")];
  await name(opted, bell.actor.id);
  const read = await send(asker, "list-opted");
  const first = await send(asker, "list-opted");
  await send(asker, "list-stranger");
  const own = await send(asker, "list-bell");
  await request("POST", "/api/v1/messages/read", {
    key: opted.key,
    json: { messageIds: [read] },
  });

  const stream = await openStream(bell.key);
  expect(stream.unread).toEqual([
    { id: first, to: { id: opted.actor.id, name: "list-opted" } },
    { id: own, to: { id: bell.actor.id, name: "list-bell" } },
  ]);
  await stream.cancel();
  const theirs = await openStream(stranger.key);
  expect(theirs.unread).toHaveLength(1);
  await theirs.cancel();
});

test("naming and clearing a doorbell apply to a stream already open", async () => {
  const [asker, bell, mine] = [
    addBot("live-asker"),
    addBot("live-bell"),
    addBot("live-mine"),
  ];
  const stream = await openStream(bell.key);
  await name(mine, "live-bell");
  const heard = await send(asker, "live-mine");
  expect(await stream.next()).toStrictEqual(notice(heard, mine.actor));

  await request("DELETE", "/api/v1/me/doorbell", { key: mine.key });
  await send(asker, "live-mine");
  const own = await send(asker, "live-bell");
  expect(await stream.next()).toStrictEqual(notice(own, bell.actor));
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
