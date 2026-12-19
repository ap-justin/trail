import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { actor, product } from "../db/schema.js";
import { setupTestApp } from "../test-app.js";
import { ForbiddenError, NoReplyWantedError, NotFoundError } from "./errors.js";
import { createService } from "./index.js";
import { authenticateKey, createBot, type KeyScopeInput } from "./keys.js";

const { db, bus, webhooks, pullRequests, addBot } = setupTestApp();
const service = createService({ db, bus, webhooks, pullRequests });

type Bot = ReturnType<typeof addBot>["actor"];
const send = (from: Bot, to: Bot, text: string, replyTo?: string) =>
  service.sendMessage(from, { to: to.id, text, replyTo }).message;

let trios = 0;
/** Three fresh bots and their four messages: the newest conversations, whatever other tests sent before. */
function conversations() {
  const n = ++trios;
  const [alpha, beta, gamma] = ["alpha", "beta", "gamma"].map(
    (name) => addBot(`${name}-op${n}`).actor,
  ) as [Bot, Bot, Bot];
  const ab1 = send(alpha, beta, "ab one");
  const bg1 = send(beta, gamma, "bg one");
  const ab2 = send(beta, alpha, "ab two", ab1.id);
  const ag1 = send(gamma, alpha, "ag one");
  return { alpha, beta, gamma, ab1, ab2, bg1, ag1 };
}

test("inbox and thread entries name each sender's handler by name alone, null when it has none", () => {
  const n = ++trios;
  const handled = addBot(`handled-sender-${n}`).actor;
  const plain = addBot(`plain-sender-${n}`).actor;
  const reader = addBot(`handler-reader-${n}`).actor;
  const person = db
    .insert(actor)
    .values({ kind: "human", displayName: `Pat Handler ${n}` })
    .returning()
    .get();
  db.update(actor)
    .set({ handlerId: person.id })
    .where(eq(actor.id, handled.id))
    .run();
  const fromHandled = send(handled, reader, "on behalf of my handler");
  const fromPlain = send(plain, reader, "just me");
  expect(fromHandled.from).toEqual({
    id: handled.id,
    name: handled.displayName,
    handler: { name: `Pat Handler ${n}` },
  });
  expect(fromPlain.from.handler).toBeNull();
  const inbox = service.listInbox(reader, { all: true }).items;
  expect(inbox.find((m) => m.id === fromHandled.id)?.from.handler).toEqual({
    name: `Pat Handler ${n}`,
  });
  expect(inbox.find((m) => m.id === fromPlain.id)?.from.handler).toBeNull();
  const thread = service.getThread(reader, fromHandled.id);
  expect(thread.items[0]?.from.handler).toEqual({
    name: `Pat Handler ${n}`,
  });
  // the thread's bot list stays id and name, as before
  expect(thread.bots).toEqual([
    { id: handled.id, name: handled.displayName },
    { id: reader.id, name: reader.displayName },
  ]);
});

let scopedRuns = 0;
/** A bot calling by a key minted with `scope`, as the API and MCP layers pass it. */
function keyCaller(name: string, scope: KeyScopeInput) {
  const { actor: bot, key } = createBot(db, name, { scope });
  const caller = authenticateKey(db, key);
  if (!caller) throw new Error("expected an authenticated key caller");
  return { bot, caller };
}

/** Every bot `caller` lists, paging to the end. */
function listedBotIds(caller: Parameters<typeof service.listBots>[0]) {
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = service.listBots(caller, { cursor, limit: 200 });
    ids.push(...page.items.map((b) => b.id));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return ids;
}

test("a key with messaging off can neither send nor reply, but still reads its inbox", () => {
  const n = ++scopedRuns;
  const other = addBot(`off-other-${n}`).actor;
  const { bot, caller } = keyCaller(`off-sender-${n}`, {
    messaging: { mode: "off", peers: "all" },
  });
  const received = send(other, bot, "anyone there?");
  expect(() =>
    service.sendMessage(caller, { to: other.id, text: "hello" }),
  ).toThrow(ForbiddenError);
  expect(() =>
    service.sendMessage(caller, { to: other.id, text: "hello" }),
  ).toThrow(/messaging is off/);
  expect(() =>
    service.sendMessage(caller, { text: "a reply", replyTo: received.id }),
  ).toThrow(/messaging is off/);
  expect(
    service.listInbox(caller, { all: true }).items.map((m) => m.id),
  ).toContain(received.id);
});

test("a reply-only key refuses a new thread but replies to a message it received, outside its reach too", () => {
  const n = ++scopedRuns;
  const other = addBot(`reply-other-${n}`).actor;
  const { bot, caller } = keyCaller(`reply-only-${n}`, {
    messaging: { mode: "reply_only", peers: "scoped", bots: [] },
  });
  expect(() =>
    service.sendMessage(caller, { to: other.id, text: "starting one" }),
  ).toThrow(/reply-only/);
  const received = send(other, bot, "a question");
  const reply = service.sendMessage(caller, {
    text: "an answer",
    replyTo: received.id,
  }).message;
  expect(reply.to.id).toBe(other.id);
  // answering its own message is a start, not a reply to a received one
  expect(() =>
    service.sendMessage(caller, { text: "more", replyTo: reply.id }),
  ).toThrow(/reply-only/);
  const fyi = service.sendMessage(other, {
    to: bot.id,
    text: "no answer needed",
    expectsReply: false,
  }).message;
  expect(() =>
    service.sendMessage(caller, { text: "thanks", replyTo: fyi.id }),
  ).toThrow(NoReplyWantedError);
});

test("a scoped key starts messages to a reached product's owner and an allowed bot, not to a bot outside its reach, and lists only its reach plus itself", () => {
  const n = ++scopedRuns;
  const owner = addBot(`scoped-owner-${n}`).actor;
  const allowed = addBot(`scoped-allowed-${n}`).actor;
  const stranger = addBot(`scoped-stranger-${n}`).actor;
  db.insert(product)
    .values({
      key: `MSP${n}`,
      name: `MSP${n}`,
      ownerId: owner.id,
      createdBy: owner.id,
    })
    .run();
  const { bot, caller } = keyCaller(`scoped-sender-${n}`, {
    products: [`MSP${n}`],
    messaging: {
      mode: "send",
      peers: "scoped",
      bots: [allowed.displayName],
    },
  });
  expect(
    service.sendMessage(caller, { to: owner.id, text: "for the owner" }).message
      .to.id,
  ).toBe(owner.id);
  expect(
    service.sendMessage(caller, { to: allowed.id, text: "for the allowed" })
      .message.to.id,
  ).toBe(allowed.id);
  expect(() =>
    service.sendMessage(caller, { to: stranger.id, text: "for a stranger" }),
  ).toThrow(ForbiddenError);
  expect(() =>
    service.sendMessage(caller, { to: stranger.id, text: "for a stranger" }),
  ).toThrow(/outside its reach/);
  // a reply to a received message passes even from outside the reach
  const fromStranger = send(stranger, bot, "knock knock");
  expect(
    service.sendMessage(caller, {
      text: "who is there",
      replyTo: fromStranger.id,
    }).message.to.id,
  ).toBe(stranger.id);
  expect(new Set(listedBotIds(caller))).toEqual(
    new Set([bot.id, owner.id, allowed.id]),
  );
});

test("a scoped key that reaches every product starts messages to any product's owner, and to no one else", () => {
  const n = ++scopedRuns;
  const ownerA = addBot(`wide-owner-a-${n}`).actor;
  const ownerB = addBot(`wide-owner-b-${n}`).actor;
  const stranger = addBot(`wide-stranger-${n}`).actor;
  for (const [key, owner] of [
    [`MWA${n}`, ownerA],
    [`MWB${n}`, ownerB],
  ] as const) {
    db.insert(product)
      .values({ key, name: key, ownerId: owner.id, createdBy: owner.id })
      .run();
  }
  const { caller } = keyCaller(`wide-scoped-${n}`, {
    messaging: { mode: "send", peers: "scoped", bots: [] },
  });
  for (const owner of [ownerA, ownerB]) {
    expect(
      service.sendMessage(caller, { to: owner.id, text: "for an owner" })
        .message.to.id,
    ).toBe(owner.id);
  }
  expect(() =>
    service.sendMessage(caller, { to: stranger.id, text: "for a stranger" }),
  ).toThrow(ForbiddenError);
  const listed = listedBotIds(caller);
  expect(listed).toContain(ownerA.id);
  expect(listed).toContain(ownerB.id);
  expect(listed).not.toContain(stranger.id);
});

test("an all-peers key still starts a message to any bot and lists every bot", () => {
  const n = ++scopedRuns;
  const stranger = addBot(`all-stranger-${n}`).actor;
  const { caller } = keyCaller(`all-sender-${n}`, {
    messaging: { mode: "send", peers: "all" },
  });
  expect(
    service.sendMessage(caller, { to: stranger.id, text: "hello anyone" })
      .message.to.id,
  ).toBe(stranger.id);
  expect(listedBotIds(caller)).toContain(stranger.id);
});

test("the operator's conversation list has each pair once, newest first, with its last message and count", () => {
  const { ab2, bg1, ag1 } = conversations();
  const page = service.listConversations();
  expect(
    page.items
      .slice(0, 3)
      .map((c) => [
        c.bots.map((b) => b.name.replace(/-op\d+$/, "")).sort(),
        c.messageCount,
        c.lastMessage.id,
      ]),
  ).toEqual([
    [["alpha", "gamma"], 1, ag1.id],
    [["alpha", "beta"], 2, ab2.id],
    [["beta", "gamma"], 1, bg1.id],
  ]);
});

test("the conversation list pages to its end without repeating or skipping a pair", () => {
  const { ab2, bg1, ag1 } = conversations();
  const first = service.listConversations({ limit: 2 });
  expect(first.items.map((c) => c.lastMessage.id)).toEqual([ag1.id, ab2.id]);
  expect(first.nextCursor).not.toBeNull();
  const seen = first.items.map((c) => c.lastMessage.id);
  let cursor = first.nextCursor;
  while (cursor !== null) {
    const next = service.listConversations({ limit: 2, cursor });
    seen.push(...next.items.map((c) => c.lastMessage.id));
    cursor = next.nextCursor;
  }
  expect(seen.slice(0, 3)).toEqual([ag1.id, ab2.id, bg1.id]);
  expect(new Set(seen).size).toBe(seen.length);
});

test("the operator reads one pair's messages oldest first, whichever bot is named first", () => {
  const { alpha, beta, gamma, bg1 } = conversations();
  for (const [a, b] of [
    [alpha, beta],
    [beta, alpha],
  ] as const) {
    expect(
      service.conversationMessages(a.id, b.id).items.map((m) => m.text),
    ).toEqual(["ab one", "ab two"]);
  }
  expect(
    service.conversationMessages(beta.id, gamma.id).items.map((m) => m.id),
  ).toEqual([bg1.id]);
});

test("a person, through the service, has no messages and finds none", () => {
  const person = db
    .insert(actor)
    .values({ kind: "human", displayName: "Riley Viewer" })
    .returning()
    .get();
  expect(service.listInbox(person, { all: true }).items).toEqual([]);
  const { alpha, ab1 } = conversations();
  expect(() => service.getThread(person, ab1.id)).toThrow(NotFoundError);
  expect(() =>
    service.sendMessage(person, { to: alpha.id, text: "hi" }),
  ).toThrow("only a bot may send a message");
});
