import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { syncEmailActor } from "../auth/identity.js";
import {
  activityEvent,
  actor,
  apiKey,
  comment,
  issue,
  message,
  product,
  project,
  projectProduct,
  webhookSubscription,
} from "../db/schema.js";
import {
  createBot,
  createKey,
  revokeKey,
  setBotHandler,
} from "../service/keys.js";
import { readEventStream, setupTestApp } from "../test-app.js";
import type { Body } from "./test-seed.js";
import { webSeed } from "./test-seed.js";

const {
  app,
  db,
  request,
  signIn,
  owner,
  addBot,
  addMember,
  addProject,
  inviteEmail,
} = setupTestApp();
const { get } = webSeed(request);

type Bot = ReturnType<typeof createBot>;

const ownerCookie = await signIn(owner, { name: "Olive Owner" });

const personId = db
  .select({ id: actor.id })
  .from(actor)
  .where(eq(actor.displayName, "Olive Owner"))
  .get()?.id as string;

const bystander = addBot("bystander");

const botRef = (bot: Bot) => ({
  id: bot.actor.id,
  name: bot.actor.displayName,
  kind: "bot",
  title: null,
  photoUrl: null,
});

function addProduct(
  key: string,
  values: Partial<typeof product.$inferInsert> = {},
) {
  return db
    .insert(product)
    .values({
      key,
      name: `The ${key} product`,
      createdBy: bystander.actor.id,
      ...values,
    })
    .returning()
    .get();
}

/** A project drawing from these products. */
function addProjectOf(
  slug: string,
  name: string,
  ...products: { id: string }[]
) {
  const { id } = db
    .insert(project)
    .values({
      slug,
      name,
      leadId: bystander.actor.id,
      createdBy: bystander.actor.id,
    })
    .returning()
    .get();
  for (const { id: productId } of products)
    db.insert(projectProduct).values({ projectId: id, productId }).run();
}

/** Minute `n` of a fixed day. */
const at = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, n));

function addMessage(from: Bot, to: Bot, createdAt: Date, text = "Hello") {
  const id = randomUUID();
  db.insert(message)
    .values({
      id,
      threadId: id,
      senderId: from.actor.id,
      recipientId: to.actor.id,
      text,
      createdAt,
    })
    .run();
}

function addEvent(by: Bot, createdAt: Date) {
  db.insert(activityEvent)
    .values({
      actorId: by.actor.id,
      subjectType: "product",
      subjectId: "any",
      action: "product.updated",
      createdAt,
    })
    .run();
}

const board = addProduct("BRD");
let items = 0;

/** An open item created by `by`, assigned to `assignee`; returns its id. */
function addItem(
  by: { id: string },
  assignee: { id: string } | null,
  createdAt: Date,
  values: Partial<typeof issue.$inferInsert> = {},
): string {
  return db
    .insert(issue)
    .values({
      productId: board.id,
      number: ++items,
      type: "issue",
      title: "Work",
      createdBy: by.id,
      assigneeId: assignee?.id,
      createdAt,
      ...values,
    })
    .returning()
    .get().id;
}

function addComment(
  by: { id: string },
  issueId: string,
  createdAt: Date,
  body = "Noted",
) {
  db.insert(comment)
    .values({ issueId, authorId: by.id, body, createdAt })
    .run();
}

function addWebhook(
  bot: Bot,
  kind: "activity" | "inbox",
  {
    pausedAt = null,
    apiKeyId = null,
  }: { pausedAt?: Date | null; apiKeyId?: string | null } = {},
) {
  db.insert(webhookSubscription)
    .values({
      actorId: bot.actor.id,
      kind,
      pausedAt,
      apiKeyId,
      url: `https://example.com/${randomUUID()}`,
      secretCipher: "sealed",
    })
    .run();
}

const prefixOf = ({ key }: { key: string }) => key.split("_")[1] as string;

/** The bot's page, which must be there. */
async function page(bot: Bot): Promise<Body> {
  const { status, body } = await get(`/bots/${bot.actor.id}`, ownerCookie);
  expect(status).toBe(200);
  return body;
}

/** The list's rows for these bots, in the list's order. */
async function rows(...bots: Bot[]): Promise<Body[]> {
  const { status, body } = await get("/bots", ownerCookie);
  expect(status).toBe(200);
  const ids = bots.map((b) => b.actor.id);
  return body.items.filter((row: Body) => ids.includes(row.bot.id));
}

test("a bot with one unrestricted key and no history reaches everything and works with no one", async () => {
  const bot = addBot("newcomer");
  const reach = {
    bot: botRef(bot),
    level: "all",
    allProducts: true,
    products: [],
    allProjects: true,
    projects: [],
    productProjects: [],
    lastActiveAt: null,
  };
  expect(await rows(bot)).toEqual([
    { ...reach, worksWith: { total: 0, top: [] } },
  ]);
  expect(await page(bot)).toEqual({
    ...reach,
    liveKeys: 1,
    actions: ["read", "issues", "comments", "status_updates", "admin"],
    messaging: { mode: "send", allBots: true, bots: [] },
    wakes: false,
    handler: null,
    worksWith: [],
  });
});

test("live keys combine into one reach, owned products first, and a revoked key adds nothing", async () => {
  const bot = createBot(db, "combiner");
  const { id: ownerId } = bot.actor;
  const first = addProduct("CMA");
  const middle = addProduct("CMM", { kind: "team" });
  const owned = addProduct("CMZ", { ownerId });
  const unlisted = addProduct("CMU");
  addProduct("CMO", { ownerId });
  addProjectOf("cm-1", "cove", first);
  addProjectOf("cm-2", "Beacon", first, unlisted);
  addProjectOf("cm-3", "atlas");
  addProjectOf("cm-4", "Drift", unlisted);
  addProjectOf("cm-5", "delta", middle, owned);
  addProjectOf("cm-6", "Anchor", owned);
  createKey(db, ownerId, {
    products: ["CMZ", "CMA"],
    projects: ["cm-1"],
    actions: ["comments", "read"],
  });
  createKey(db, ownerId, {
    products: ["CMM", "CMA"],
    projects: ["cm-3"],
    actions: ["issues", "read"],
  });
  revokeKey(db, prefixOf(bot));

  const reach = {
    level: "scoped",
    allProducts: false,
    products: [
      { key: "CMZ", name: "The CMZ product", kind: "product", owned: true },
      { key: "CMA", name: "The CMA product", kind: "product", owned: false },
      { key: "CMM", name: "The CMM product", kind: "team", owned: false },
    ],
    allProjects: false,
    projects: [
      { slug: "cm-3", name: "atlas" },
      { slug: "cm-1", name: "cove" },
    ],
    productProjects: [
      { slug: "cm-6", name: "Anchor" },
      { slug: "cm-2", name: "Beacon" },
      { slug: "cm-5", name: "delta" },
    ],
  };
  expect(await rows(bot)).toEqual([expect.objectContaining(reach)]);
  expect(await page(bot)).toMatchObject({
    ...reach,
    liveKeys: 2,
    actions: ["read", "issues", "comments"],
  });
});

test("a scoped key's projects through products are the ones the bot itself reads as implied", async () => {
  const first = addProduct("IMA");
  addProjectOf("im-1", "Listed", first);
  addProjectOf("im-2", "Implied", first);
  addProjectOf("im-3", "Implied too", first);
  const bot = createBot(db, "implied", {
    scope: { products: ["IMA"], projects: ["im-1"] },
  });
  const whoami: Body = await (
    await request("GET", "/api/v1/whoami", { key: bot.key })
  ).json();
  expect(whoami.impliedProjects).toEqual(["im-2", "im-3"]);
  expect((await page(bot)).productProjects).toEqual([
    { slug: "im-2", name: "Implied" },
    { slug: "im-3", name: "Implied too" },
  ]);
});

test("scoped keys that together allow everything stay scoped, listing only the products the bot owns", async () => {
  const bot = createBot(db, "adder", {
    scope: { actions: ["read", "issues", "comments"] },
  });
  const listed = addProduct("ADA");
  addProduct("ADB", { ownerId: bot.actor.id });
  addProjectOf("ad-1", "Listed", listed);
  addProjectOf("ad-2", "Drawing", listed);
  const everywhere = {
    level: "scoped",
    allProducts: true,
    products: [
      { key: "ADB", name: "The ADB product", kind: "product", owned: true },
    ],
    allProjects: true,
    projects: [],
    productProjects: [],
  };
  expect(await page(bot)).toMatchObject({
    ...everywhere,
    actions: ["read", "issues", "comments"],
  });

  createKey(db, bot.actor.id, {
    products: ["ADA"],
    projects: ["ad-1"],
    actions: ["status_updates", "admin"],
  });
  expect(await page(bot)).toMatchObject({
    ...everywhere,
    actions: ["read", "issues", "comments", "status_updates", "admin"],
  });

  createKey(db, bot.actor.id);
  expect(await page(bot)).toMatchObject({ level: "all", liveKeys: 3 });
});

test("an inbox-only key and no live key reach nothing, and an inbox-only key beside a scoped one adds nothing", async () => {
  const bot = createBot(db, "inboxer", { scope: { inboxOnly: true } });
  addProduct("INA", { ownerId: bot.actor.id });
  const nothing = {
    allProducts: false,
    products: [],
    allProjects: false,
    projects: [],
    productProjects: [],
    actions: [],
  };
  expect(await page(bot)).toMatchObject({
    ...nothing,
    level: "inbox",
    liveKeys: 1,
  });

  const scoped = createKey(db, bot.actor.id, {
    products: ["INA"],
    actions: ["read"],
  });
  expect(await page(bot)).toMatchObject({
    level: "scoped",
    liveKeys: 2,
    allProducts: false,
    allProjects: false,
    actions: ["read"],
  });

  revokeKey(db, prefixOf(bot));
  revokeKey(db, prefixOf(scoped));
  expect(await page(bot)).toMatchObject({
    ...nothing,
    level: "none",
    liveKeys: 0,
    messaging: { mode: "off", allBots: false, bots: [] },
  });
});

test("messaging is the widest mode of any live key, then the widest reach among the keys with that mode", async () => {
  const bot = createBot(db, "messenger", {
    scope: { messaging: { mode: "off" } },
  });
  const { id } = bot.actor;
  const [listedOwner, drawnOwner, zed, amy] = [
    "Msg listed owner",
    "msg drawn owner",
    "msg zed",
    "Msg amy",
  ].map(addBot) as [Bot, Bot, Bot, Bot];
  addProduct("MSA", { ownerId: listedOwner.actor.id });
  addProduct("MSB", { ownerId: id });
  addProduct("MSN");
  const drawn = addProduct("MSD", { ownerId: drawnOwner.actor.id });
  addProjectOf("ms-1", "Drawn", drawn);
  const messaging = async () => (await page(bot)).messaging;

  expect(await messaging()).toEqual({ mode: "off", allBots: false, bots: [] });

  createKey(db, id, { messaging: { mode: "reply_only" } });
  expect(await messaging()).toEqual({
    mode: "reply_only",
    allBots: true,
    bots: [],
  });

  createKey(db, id, {
    products: ["MSA", "MSB", "MSN"],
    projects: ["ms-1"],
    messaging: { mode: "send", peers: "scoped", bots: [zed.actor.id] },
  });
  createKey(db, id, {
    inboxOnly: true,
    messaging: {
      mode: "send",
      peers: "scoped",
      bots: [amy.actor.id, zed.actor.id],
    },
  });
  expect(await messaging()).toEqual({
    mode: "send",
    allBots: false,
    bots: ["Msg amy", "msg drawn owner", "Msg listed owner", "msg zed"],
  });

  createKey(db, id, { inboxOnly: true });
  expect(await messaging()).toEqual({ mode: "send", allBots: true, bots: [] });
});

test("bots sort by their newest change or sent message, those with neither last, ties A to Z", async () => {
  const [quietB, quietA, writer, sender, tied] = [
    "sort quiet b",
    "Sort quiet a",
    "sort writer",
    "Sort sender",
    "sort Tied",
  ].map(addBot) as [Bot, Bot, Bot, Bot, Bot];
  addEvent(writer, at(1));
  addEvent(writer, at(4));
  addMessage(writer, quietA, at(3));
  addEvent(sender, at(2));
  addMessage(sender, quietB, at(6));
  addMessage(sender, writer, at(5));
  addEvent(tied, at(4));

  const seen = (await rows(quietB, quietA, writer, sender, tied)).map((row) => [
    row.bot.name,
    row.lastActiveAt,
  ]);
  expect(seen).toEqual([
    ["Sort sender", "2026-01-01T00:06:00.000Z"],
    ["sort Tied", "2026-01-01T00:04:00.000Z"],
    ["sort writer", "2026-01-01T00:04:00.000Z"],
    ["Sort quiet a", null],
    ["sort quiet b", null],
  ]);
  expect((await page(sender)).lastActiveAt).toBe("2026-01-01T00:06:00.000Z");
  expect((await page(quietB)).lastActiveAt).toBeNull();
});

test("of a bot's own webhooks only an unpaused inbox one wakes it, while the key it sends on is live", async () => {
  const bot = addBot("sleeper");
  const wakes = async () => (await page(bot)).wakes;
  const recorded = createKey(db, bot.actor.id);
  const { id: apiKeyId } = db
    .select({ id: apiKey.id })
    .from(apiKey)
    .where(eq(apiKey.prefix, prefixOf(recorded)))
    .get() as { id: string };
  addWebhook(bot, "activity");
  addWebhook(bot, "inbox", { pausedAt: at(1) });
  expect(await wakes()).toBe(false);

  addWebhook(bot, "inbox", { apiKeyId });
  expect(await wakes()).toBe(true);
  revokeKey(db, prefixOf(recorded));
  expect(await wakes()).toBe(false);

  // with no key recorded, any live key of the bot's sends it
  addWebhook(bot, "inbox");
  expect(await wakes()).toBe(true);
  revokeKey(db, prefixOf(bot));
  expect(await wakes()).toBe(false);
});

test("a bot is woken through its doorbell while the doorbell listens or its inbox webhook is unpaused", async () => {
  const [bell, named, other] = ["wb bell", "wb named", "wb other"].map(
    addBot,
  ) as [Bot, Bot, Bot];
  const wake = () =>
    Promise.all([bell, named, other].map(async (b) => (await page(b)).wakes));
  await request("PUT", "/api/v1/me/doorbell", {
    key: named.key,
    json: { bot: "wb bell" },
  });
  expect(await wake()).toEqual([false, false, false]);

  const stream = readEventStream(
    await app.request("/api/v1/messages/stream", {
      headers: { authorization: `Bearer ${bell.key}` },
    }),
  );
  await stream.next();
  expect(await wake()).toEqual([true, true, false]);
  await stream.cancel();
  await vi.waitFor(async () =>
    expect(await wake()).toEqual([false, false, false]),
  );

  addWebhook(bell, "inbox", { pausedAt: at(1) });
  expect(await wake()).toEqual([false, false, false]);
  addWebhook(bell, "inbox");
  expect(await wake()).toEqual([true, true, false]);
});

test("a bot's handler is named without their address", async () => {
  const bot = addBot("handled");
  inviteEmail("hana@studio.example");
  syncEmailActor(db, "hana@studio.example");
  setBotHandler(db, bot.actor.id, "hana@studio.example");
  expect((await page(bot)).handler).toBe("hana");
});

test("contact counts messages, items and comments both ways, each comment once for a pair, between bots alone", async () => {
  const [hub, mate, third] = ["Hub", "Mate", "Third"].map(addBot) as [
    Bot,
    Bot,
    Bot,
  ];
  const person = { id: personId };
  addMessage(hub, mate, at(1));
  addMessage(mate, hub, at(2));
  addMessage(hub, mate, at(3));
  const handed = addItem(hub.actor, mate.actor, at(4));
  addItem(mate.actor, hub.actor, at(5), {
    status: "canceled",
    completedAt: at(6),
  });
  addComment(hub.actor, handed, at(7));
  addComment(mate.actor, handed, at(8));
  const matesOwn = addItem(mate.actor, mate.actor, at(9));
  addComment(hub.actor, matesOwn, at(10));
  addComment(mate.actor, matesOwn, at(50));
  const between = addItem(third.actor, mate.actor, at(11));
  addComment(hub.actor, between, at(12));
  const unassigned = addItem(third.actor, null, at(13));
  addComment(hub.actor, unassigned, at(14));
  const note = addItem(hub.actor, null, at(15), {
    type: "note",
    status: "archived",
  });
  addComment(third.actor, note, at(16));
  addItem(hub.actor, hub.actor, at(60));
  const persons = addItem(person, hub.actor, at(61));
  addComment(hub.actor, persons, at(62));
  addComment(person, handed, at(63));

  const hubAndMate = {
    messages: 3,
    items: 2,
    comments: 4,
    total: 9,
    lastAt: "2026-01-01T00:12:00.000Z",
  };
  const hubAndThird = {
    messages: 0,
    items: 0,
    comments: 3,
    total: 3,
    lastAt: "2026-01-01T00:16:00.000Z",
  };
  const mateAndThird = {
    messages: 0,
    items: 1,
    comments: 0,
    total: 1,
    lastAt: "2026-01-01T00:11:00.000Z",
  };
  expect((await page(hub)).worksWith).toEqual([
    { bot: botRef(mate), ...hubAndMate },
    { bot: botRef(third), ...hubAndThird },
  ]);
  expect((await page(mate)).worksWith).toEqual([
    { bot: botRef(hub), ...hubAndMate },
    { bot: botRef(third), ...mateAndThird },
  ]);
  expect((await page(third)).worksWith).toEqual([
    { bot: botRef(hub), ...hubAndThird },
    { bot: botRef(mate), ...mateAndThird },
  ]);
  const [row] = await rows(hub);
  expect(row.worksWith).toEqual({ total: 2, top: ["Mate", "Third"] });
});

test("a pair with only unanswered messages is listed nowhere, until a reply or a shared item makes every message count", async () => {
  const [asker, answerer, helper] = ["Asker", "Answerer", "Helper"].map(
    addBot,
  ) as [Bot, Bot, Bot];
  addMessage(asker, answerer, at(1));
  addMessage(asker, answerer, at(2));
  addMessage(asker, helper, at(3));
  for (const bot of [asker, answerer, helper])
    expect((await page(bot)).worksWith).toEqual([]);
  for (const row of await rows(asker, answerer, helper))
    expect(row.worksWith).toEqual({ total: 0, top: [] });

  addMessage(answerer, asker, at(4));
  addItem(helper.actor, asker.actor, at(1));
  expect((await page(asker)).worksWith).toEqual([
    {
      bot: botRef(answerer),
      messages: 3,
      items: 0,
      comments: 0,
      total: 3,
      lastAt: "2026-01-01T00:04:00.000Z",
    },
    {
      bot: botRef(helper),
      messages: 1,
      items: 1,
      comments: 0,
      total: 2,
      lastAt: "2026-01-01T00:03:00.000Z",
    },
  ]);
  const [row] = await rows(asker);
  expect(row.worksWith).toEqual({ total: 2, top: ["Answerer", "Helper"] });
});

test("contacts sort by total, then newest contact, then A to Z, and the list names the first three", async () => {
  const [centre, zoe, amy, late, most] = [
    "Centre",
    "rank zoe",
    "Rank amy",
    "rank late",
    "rank most",
  ].map(addBot) as [Bot, Bot, Bot, Bot, Bot];
  addItem(centre.actor, zoe.actor, at(1));
  addItem(centre.actor, amy.actor, at(1));
  addItem(centre.actor, late.actor, at(2));
  addItem(centre.actor, most.actor, at(0));
  addItem(centre.actor, most.actor, at(0));
  const names = (await page(centre)).worksWith.map((w: Body) => w.bot.name);
  expect(names).toEqual(["rank most", "rank late", "Rank amy", "rank zoe"]);
  const [row] = await rows(centre);
  expect(row.worksWith).toEqual({
    total: 4,
    top: ["rank most", "rank late", "Rank amy"],
  });
});

test("no response holds a key, a key's prefix, an email address or a message's or comment's text", async () => {
  const [talker, listener] = ["Talker", "Listener"].map(addBot) as [Bot, Bot];
  inviteEmail("secret.person@studio.example");
  syncEmailActor(db, "secret.person@studio.example");
  setBotHandler(db, talker.actor.id, "secret.person@studio.example");
  addMessage(talker, listener, at(1), "a private question");
  addMessage(listener, talker, at(2), "a private answer");
  const shared = addItem(talker.actor, listener.actor, at(3), {
    title: "a private title",
  });
  addComment(listener.actor, shared, at(4), "a private comment");

  for (const path of ["/bots", `/bots/${talker.actor.id}`]) {
    const res = await request("GET", `/api/web${path}`, {
      key: null,
      cookie: ownerCookie,
    });
    const text = await res.text();
    expect(text).toContain('"Listener"');
    for (const secret of [
      talker.key,
      prefixOf(talker),
      prefixOf(listener),
      "@studio.example",
      "a private",
    ])
      expect(text).not.toContain(secret);
  }
});

let members = 0;

test.each(["/bots", `/bots/${bystander.actor.id}`])(
  "GET %s is, for an invited member, the same 404 as a route that does not exist",
  async (path) => {
    const member = await addMember(`member-${++members}`, [addProject().id]);
    expect(await get(path, member)).toEqual({
      status: 404,
      body: {
        error: {
          code: "not_found",
          message: `no route GET /api/web${path}`,
        },
      },
    });
    expect((await get(path, ownerCookie)).status).toBe(200);
  },
);

test("an unknown id and a person's id are a 404 that doesn't echo the id", async () => {
  for (const id of ["no-such-id", personId]) {
    expect(await get(`/bots/${id}`, ownerCookie)).toEqual({
      status: 404,
      body: { error: { code: "not_found", message: "no bot with that id" } },
    });
  }
});
