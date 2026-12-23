import { expect, test } from "vitest";
import { actor } from "../db/schema.js";
import { createBot } from "../service/keys.js";
import { setupTestApp } from "../test-app.js";

const { app, db, bot, request, addBot, addProject, owner, signIn } =
  setupTestApp();

// biome-ignore lint/suspicious/noExplicitAny: loose response bodies for field reads
type Body = Record<string, any>;

const putDoorbell = (json: unknown, key: string = bot.key) =>
  request("PUT", "/api/v1/me/doorbell", { key, json });

const whoami = async (key: string = bot.key) =>
  (await (await request("GET", "/api/v1/whoami", { key })).json()) as Body;

test("a bot names its doorbell by name in any case or by id, and whoami shows it", async () => {
  const bell = addBot("Front-Door");
  const ref = { id: bell.actor.id, name: "Front-Door" };
  expect((await whoami()).doorbell).toBeNull();
  for (const named of ["front-DOOR", bell.actor.id]) {
    const res = await putDoorbell({ bot: named });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ doorbell: ref });
    expect((await whoami()).doorbell).toEqual(ref);
  }
  expect((await whoami(bell.key)).doorbell).toBeNull();
});

test("naming another doorbell replaces the first, and clearing twice leaves none, while another bot's stays", async () => {
  const mine = addBot("mover");
  const other = addBot("stayer");
  const [first, second] = [addBot("bell-one"), addBot("bell-two")];
  await putDoorbell({ bot: first.actor.id }, mine.key);
  await putDoorbell({ bot: second.actor.id }, mine.key);
  expect((await whoami(mine.key)).doorbell.name).toBe("bell-two");
  await putDoorbell({ bot: first.actor.id }, other.key);
  for (let i = 0; i < 2; i++) {
    const res = await request("DELETE", "/api/v1/me/doorbell", {
      key: mine.key,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ doorbell: null });
  }
  expect((await whoami(mine.key)).doorbell).toBeNull();
  expect((await whoami(other.key)).doorbell).toEqual({
    id: first.actor.id,
    name: "bell-one",
  });
});

test("a person, the bot itself and an unknown bot are refused, and the doorbell stays", async () => {
  const mine = addBot("picky");
  const bell = addBot("picky-bell");
  const person = db
    .insert(actor)
    .values({ kind: "human", displayName: "Pat" })
    .returning()
    .get();
  await putDoorbell({ bot: bell.actor.id }, mine.key);
  for (const [named, status] of [
    [person.id, 422],
    [mine.actor.id, 422],
    ["Picky", 422],
    ["nobody-here", 404],
    ["", 422],
  ] as const) {
    const res = await putDoorbell({ bot: named }, mine.key);
    expect(res.status, named).toBe(status);
  }
  expect((await whoami(mine.key)).doorbell.name).toBe("picky-bell");
});

test("a key limited to one product and to reading names a doorbell, for its own bot alone", async () => {
  const bell = addBot("scoped-bell");
  const product = addProject("DBL");
  const reader = createBot(db, "doorbell-reader", {
    scope: { products: [product.key], actions: ["read"] },
  });
  const other = addBot("doorbell-bystander");
  const res = await putDoorbell({ bot: "scoped-bell" }, reader.key);
  expect(res.status).toBe(200);
  expect((await whoami(reader.key)).doorbell.id).toBe(bell.actor.id);
  expect((await whoami(other.key)).doorbell).toBeNull();
});

test("a signed-in person is a 401", async () => {
  const cookie = await signIn(owner);
  const res = await app.request("/api/v1/me/doorbell", {
    method: "PUT",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ bot: bot.actor.id }),
  });
  expect(res.status).toBe(401);
});
