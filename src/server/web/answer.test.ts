import { eq } from "drizzle-orm";
import { expect, onTestFinished, test } from "vitest";
import { activityEvent, webhookDelivery } from "../db/schema.js";
import { createService } from "../service/index.js";
import { atFakeTimeAsync, setupTestApp } from "../test-app.js";
import { type Body, webSeed } from "./test-seed.js";

const {
  request,
  addMember,
  addProject,
  addBot,
  db,
  bus,
  webhooks,
  pullRequests,
} = setupTestApp();
const seed = webSeed(request);
const service = createService({ db, bus, webhooks, pullRequests });

const product = addProject("answers");
const hana = await addMember("hana-m", [product.id], { name: "Hana Mori" });

/** A todo waiting on Hana, its ask offering `choices` when given. */
async function asked(choices?: string[], extra: Record<string, unknown> = {}) {
  const key = await seed.item(product.key, "todo", extra);
  const item = await ask(key, { choices });
  return { key, waitingSince: item.waitingSince as string };
}

async function ask(key: string, json: Record<string, unknown> = {}) {
  const res = await request("PATCH", `/api/v1/items/${key}`, {
    json: { waiting_on: "Hana", ask: "Merge it?", ...json },
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as Body;
}

async function answer(key: string, json: unknown, cookie = hana) {
  const res = await request("POST", `/api/web/items/${key}/answer`, {
    key: null,
    cookie,
    json,
  });
  return { status: res.status, body: (await res.json()) as Body };
}

const page = async (key: string, cookie = hana) =>
  (await seed.get(`/items/${key}`, cookie)).body;

const comments = (item: Body) =>
  item.timeline
    .filter((e: Body) => e.kind === "comment")
    .map((e: Body) => [e.actor.name, e.comment.body]);

const waiting = { waitingOn: "Hana", ask: "Merge it?" };
const notWaiting = {
  waitingOn: null,
  ask: null,
  waitingSince: null,
  waitingSetBy: null,
  choices: null,
  waitingOnYou: false,
};

test("answering with a choice leaves it as the person's comment, ends the wait and takes the item off their home", async () => {
  const { key, waitingSince } = await asked(["Merge", "Hold"]);
  const home = async () =>
    (await seed.get("/waiting-on-you", hana)).body.groups.flatMap((g: Body) =>
      g.items.map((i: Body) => [i.key, i.choices]),
    );
  expect(await home()).toContainEqual([key, ["Merge", "Hold"]]);
  expect(await page(key)).toMatchObject({
    ...waiting,
    choices: ["Merge", "Hold"],
    waitingOnYou: true,
  });

  const { status, body } = await answer(key, { waitingSince, choice: "Hold" });
  expect(status).toBe(201);
  expect(body).toMatchObject({
    kind: "comment",
    actor: { name: "Hana Mori", kind: "human" },
    item: { key, waitingOn: null, choices: null },
    comment: { body: "Hold" },
  });
  const after = await page(key);
  expect(after).toMatchObject(notWaiting);
  expect(comments(after)).toEqual([["Hana Mori", "Hold"]]);
  expect(
    after.timeline.slice(-2).map((e: Body) => [e.kind, e.actor.name]),
  ).toEqual([
    ["comment", "Hana Mori"],
    ["ask_cleared", "Hana Mori"],
  ]);
  expect((await home()).map(([k]: string[]) => k)).not.toContain(key);
});

test.each([
  ["with choices", ["Merge", "Hold"]],
  ["without", undefined],
])(
  "an ask %s takes an answer in the person's own words",
  async (_, choices) => {
    const { key, waitingSince } = await asked(choices);
    const { status } = await answer(key, {
      waitingSince,
      body: "Merge **after** the holidays",
    });
    expect(status).toBe(201);
    const after = await page(key);
    expect(after).toMatchObject(notWaiting);
    expect(comments(after)).toEqual([
      ["Hana Mori", "Merge **after** the holidays"],
    ]);
  },
);

test("the assigned bot hears of an answer once, though the answer also leaves its item ready", async () => {
  const worker = addBot("worker").actor;
  const inbox = () =>
    service
      .listUnifiedInbox(worker)
      .items.filter((entry) => entry.kind === "item");
  const { key, waitingSince } = await asked(["Merge", "Hold"], {
    assignee: worker.id,
  });
  const woken: string[] = [];
  const stop = bus.subscribeItems(({ recipientId }) => woken.push(recipientId));
  await answer(key, { waitingSince, choice: "Merge" });
  stop();
  expect(woken.filter((id) => id === worker.id)).toHaveLength(1);
  expect(inbox()).toMatchObject([{ reason: "ready", key }]);
});

test("the bot that set the ask hears of its answer once, with no other tie to the item or with several", async () => {
  const asker = addBot("asks only");
  const inbox = (actor: typeof asker.actor) =>
    service
      .listUnifiedInbox(actor)
      .items.filter((entry) => entry.kind === "item");
  const askAs = async (key: string, apiKey: string) => {
    const res = await request("PATCH", `/api/v1/items/${key}`, {
      key: apiKey,
      json: { waiting_on: "Hana", ask: "Merge it?" },
    });
    expect(res.status, await res.clone().text()).toBe(200);
    return ((await res.json()) as Body).waitingSince as string;
  };
  const woken: string[] = [];
  const stop = bus.subscribeItems(({ recipientId }) => woken.push(recipientId));
  onTestFinished(stop);
  const wakes = ({ id }: { id: string }) =>
    woken.filter((recipient) => recipient === id).length;

  // created by and assigned to another bot
  const key = await seed.item(product.key, "todo");
  const waitingSince = await askAs(key, asker.key);
  expect(inbox(asker.actor)).toEqual([]);
  await answer(key, { waitingSince, body: "Merge it" });
  expect(inbox(asker.actor)).toMatchObject([{ reason: "comment", key }]);
  expect(wakes(asker.actor)).toBe(1);

  // the asker is also the assignee and an earlier commenter
  const worker = addBot("asks and works");
  const own = await seed.item(product.key, "todo", {
    assignee: worker.actor.id,
  });
  await request("POST", `/api/v1/items/${own}/comments`, {
    key: worker.key,
    json: { body: "Ready for a look" },
  });
  const since = await askAs(own, worker.key);
  woken.length = 0;
  await answer(own, { waitingSince: since, body: "Merge it" });
  expect(inbox(worker.actor)).toMatchObject([{ key: own }]);
  expect(wakes(worker.actor)).toBe(1);
});

test("a comment, a new ask and its choices sent in one update, then answered, leave both comments in order and the wait over", async () => {
  const { key } = await asked(["Merge", "Hold"]);
  const { waitingSince } = await ask(key, {
    comment: "The checks pass now",
    ask: "Merge or wait for Monday?",
    choices: ["Merge now", "Monday"],
  });
  expect((await answer(key, { waitingSince, choice: "Monday" })).status).toBe(
    201,
  );
  const after = await page(key);
  expect(after).toMatchObject(notWaiting);
  expect(comments(after)).toEqual([
    ["tester", "The checks pass now"],
    ["Hana Mori", "Monday"],
  ]);
});

test("a webhook that skips inbox news gets neither half of an answer its bot was told of, and one that doesn't gets both", async () => {
  const worker = addBot("skips").actor;
  const { key, waitingSince } = await asked(["Merge", "Hold"], {
    assignee: worker.id,
  });
  // blocked too, so the end of the wait makes nothing ready
  const blocker = await seed.item(product.key, "todo");
  const blocked = await request("PATCH", `/api/v1/items/${key}`, {
    json: { dependsOn: [blocker] },
  });
  expect(blocked.status).toBe(200);
  const hook = (skipInbox: boolean) =>
    service.createWebhook(worker, {
      url: `https://example.com/hook/${skipInbox}`,
      secret: "whsec_answer_0123456789abcdef",
      products: [product.key],
      skipInbox,
    });
  const skipping = await hook(true);
  const raw = await hook(false);
  const queued = ({ id }: { id: string }) =>
    db
      .select({ type: webhookDelivery.type })
      .from(webhookDelivery)
      .where(eq(webhookDelivery.subscriptionId, id))
      .all()
      .map(({ type }) => type)
      .sort();
  await answer(key, { waitingSince, choice: "Merge" });
  expect(queued(skipping)).toEqual([]);
  // the item's update goes out under its old and its new name
  expect(queued(raw)).toEqual([
    "trail.comment.created",
    "trail.issue.updated",
    "trail.item.updated",
  ]);
  await request("PATCH", `/api/v1/items/${key}`, { json: { priority: 1 } });
  expect(queued(skipping)).toContain("trail.item.updated");
});

test.each([
  ["their first name in another case", "hANA"],
  ["their login in another case", "HANA-M"],
])("a wait set by %s is theirs to answer", async (_, name) => {
  const key = await seed.item(product.key, "todo");
  const { waitingSince } = await ask(key, { waiting_on: name });
  expect(await page(key)).toMatchObject({
    waitingOn: name,
    waitingOnYou: true,
  });
  expect((await answer(key, { waitingSince, body: "Yes" })).status).toBe(201);
});

test("an answer whose wait cannot be ended leaves no comment, inbox entry or activity behind", async () => {
  const worker = addBot("refused").actor;
  const { key, waitingSince } = await asked(["Merge", "Hold"], {
    assignee: worker.id,
  });
  const inbox = () => service.listUnifiedInbox(worker).items;
  const events = () => db.select({ id: activityEvent.id }).from(activityEvent);
  const before = { inbox: inbox(), events: events().all() };
  db.$client.exec(
    `create temp trigger refuse_wait before update of waiting_on on issue
     begin select raise(abort, 'refused'); end`,
  );
  try {
    const { status } = await answer(key, { waitingSince, choice: "Merge" });
    expect(status).toBe(500);
  } finally {
    db.$client.exec("drop trigger refuse_wait");
  }
  const after = await page(key);
  expect(after).toMatchObject({
    ...waiting,
    waitingSince,
    choices: ["Merge", "Hold"],
  });
  expect(comments(after)).toEqual([]);
  expect(inbox()).toEqual(before.inbox);
  expect(events().all()).toEqual(before.events);
});

test("someone the item isn't waiting on sees the ask and can't answer it", async () => {
  const lou = await addMember("lou-r", [product.id], { name: "Lou Reed" });
  const { key, waitingSince } = await asked(["Merge", "Hold"]);
  expect(await page(key, lou)).toMatchObject({
    ...waiting,
    choices: ["Merge", "Hold"],
    waitingOnYou: false,
  });
  const refused = await answer(key, { waitingSince, choice: "Merge" }, lou);
  expect(refused).toEqual({
    status: 403,
    body: {
      error: {
        code: "forbidden",
        message: "This item is waiting on Hana, so only they can answer.",
      },
    },
  });
  const after = await page(key);
  expect(after).toMatchObject(waiting);
  expect(comments(after)).toEqual([]);
});

test("someone of the right name who can't see the product gets a 404, and a signed-out caller a 401", async () => {
  const elsewhere = addProject("elsewhere");
  const other = await addMember("hana-x", [elsewhere.id], { name: "Hana Ito" });
  const { key, waitingSince } = await asked();
  const body = { waitingSince, body: "Yes" };
  expect((await answer(key, body, other)).status).toBe(404);
  expect((await answer(key, body, "")).status).toBe(401);
  expect(await page(key)).toMatchObject(waiting);
});

test("an answer sent twice posts one comment: the second is told the ask was answered", async () => {
  const { key, waitingSince } = await asked(["Merge", "Hold"]);
  const sent = { waitingSince, choice: "Merge" };
  const results = await Promise.all([answer(key, sent), answer(key, sent)]);
  expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  expect(results.find((r) => r.status === 409)?.body.error).toEqual({
    code: "ask_changed",
    message: "This ask was already answered or withdrawn.",
  });
  expect(comments(await page(key))).toEqual([["Hana Mori", "Merge"]]);
});

test("an answer to an ask that has since changed is refused, and the new ask still waits", async () => {
  const key = await seed.item(product.key, "todo");
  const [first] = await atFakeTimeAsync(
    [
      () => ask(key, { choices: ["Merge", "Hold"] }),
      () =>
        ask(key, { ask: "Merge and announce?", choices: ["Merge", "Hold"] }),
    ],
    60_000,
  );
  const { status, body } = await answer(key, {
    waitingSince: first?.waitingSince,
    choice: "Merge",
  });
  expect(status).toBe(409);
  expect(body.error).toEqual({
    code: "ask_changed",
    message: "This ask has changed. Read the new one, then answer.",
  });
  const after = await page(key);
  expect(after).toMatchObject({ ...waiting, ask: "Merge and announce?" });
  expect(comments(after)).toEqual([]);
});

test.each([
  ["a choice the ask doesn't offer", { choice: "Ship it" }],
  ["an empty answer", { body: "  " }],
  ["both a choice and a text", { choice: "Merge", body: "Merge" }],
  ["neither", {}],
])("%s is a 422, and the item still waits", async (_, sent) => {
  const { key, waitingSince } = await asked(["Merge", "Hold"]);
  expect((await answer(key, { waitingSince, ...sent })).status).toBe(422);
  const after = await page(key);
  expect(after).toMatchObject(waiting);
  expect(comments(after)).toEqual([]);
});

test("a comment by the person an item waits on leaves it waiting", async () => {
  const { key } = await asked();
  const res = await request("POST", `/api/web/items/${key}/comments`, {
    key: null,
    cookie: hana,
    json: { body: "Looking" },
  });
  expect(res.status).toBe(201);
  const after = await page(key);
  expect(after).toMatchObject({ ...waiting, waitingOnYou: true });
  expect(comments(after)).toEqual([["Hana Mori", "Looking"]]);
});
