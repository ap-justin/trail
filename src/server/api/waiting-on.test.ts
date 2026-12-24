import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { idempotencyKey, issue } from "../db/schema.js";
import { storeResult } from "../service/idempotency.js";
import { createBot } from "../service/keys.js";
import { atFakeTimeAsync, projectKey, setupTestApp } from "../test-app.js";

const { bot, db, request } = setupTestApp();

// biome-ignore lint/suspicious/noExplicitAny: loose response bodies for field reads
type Body = Record<string, any>;

async function json(res: Response, status: number) {
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(status);
  return (await res.json()) as Body;
}

test("PATCH /items/{key} sets a wait that GET /items/{key} and GET /items?waiting_on carry, and null clears it", async () => {
  const product = await json(
    await request("POST", "/api/v1/products", {
      json: { key: projectKey(), name: "rest waits" },
    }),
    201,
  );
  const todo = await json(
    await request("POST", "/api/v1/items", {
      json: { type: "todo", product: product.key, title: "pick a region" },
    }),
    201,
  );
  const set = await json(
    await request("PATCH", `/api/v1/items/${todo.key}`, {
      json: {
        waiting_on: "Justin",
        ask: "Pick a region",
        choices: ["Frankfurt", "Virginia"],
      },
    }),
    200,
  );
  const wait = {
    waitingOn: "Justin",
    ask: "Pick a region",
    waitingSince: set.waitingSince,
    waitingSetBy: bot.actor.id,
    choices: ["Frankfurt", "Virginia"],
  };
  expect(set).toMatchObject(wait);
  expect(
    await json(await request("GET", `/api/v1/items/${todo.key}`), 200),
  ).toMatchObject(wait);
  const listed = await json(
    await request("GET", "/api/v1/items?waiting_on=justin"),
    200,
  );
  expect(listed.items.map((i: Body) => [i.key, i.waitingOn, i.ask])).toEqual([
    [todo.key, "Justin", "Pick a region"],
  ]);

  const refused = await json(
    await request("PATCH", `/api/v1/items/${todo.key}`, {
      json: { waiting_on: "Hana" },
    }),
    422,
  );
  expect(refused.error.message).toBe(
    "waiting_on needs an ask: send ask with it, one sentence on what the person has to do, like Choose the bucket's region",
  );

  expect(
    await json(
      await request("PATCH", `/api/v1/items/${todo.key}`, {
        json: { waiting_on: null },
      }),
      200,
    ),
  ).toMatchObject({
    waitingOn: null,
    ask: null,
    waitingSince: null,
    waitingSetBy: null,
    choices: null,
  });
  expect(
    (await json(await request("GET", "/api/v1/items?waiting_on=justin"), 200))
      .items,
  ).toEqual([]);
});

test("the spec lists the wait on the item, the update body and the list query", async () => {
  const spec = (await (
    await request("GET", "/api/v1/openapi.json", { key: null })
  ).json()) as {
    paths: Record<
      string,
      Record<string, { parameters?: { in: string; name: string }[] }>
    >;
    components: {
      schemas: Record<string, { properties: Record<string, unknown> }>;
    };
  };
  const { schemas } = spec.components;
  expect(Object.keys(schemas.Item?.properties ?? {})).toEqual(
    expect.arrayContaining([
      "waitingOn",
      "ask",
      "waitingSince",
      "waitingSetBy",
      "choices",
    ]),
  );
  expect(schemas.ItemUpdate?.properties).toMatchObject({
    waiting_on: { type: ["string", "null"], maxLength: 60 },
    ask: { type: "string", maxLength: 280 },
    choices: { type: "array", minItems: 2, maxItems: 4 },
  });
  const payload = schemas.ActivityEvent?.properties.payload as {
    properties: Record<string, unknown>;
  };
  expect(Object.keys(payload.properties)).toEqual(
    expect.arrayContaining(["waitingOn", "ask", "waitingSince"]),
  );
  expect(
    spec.paths["/items"]?.get?.parameters
      ?.filter((p) => p.in === "query")
      .map((p) => p.name),
  ).toContain("waiting_on");
});

test("an import re-run that moves a waiting item to done ends the wait too", async () => {
  const imported = (status: string) => ({
    externalRef: "P-WAIT",
    key: "IWT",
    name: "Imported waits",
    issues: [
      {
        externalRef: "lin-wait",
        title: "carry over",
        status,
        createdAt: "2026-01-02T03:04:05.000Z",
      },
    ],
  });
  await json(
    await request("POST", "/api/v1/import", { json: imported("Todo") }),
    200,
  );
  const set = await json(
    await request("PATCH", "/api/v1/items/IWT-1", {
      json: {
        waiting_on: "Justin",
        ask: "Pick a region",
        choices: ["Frankfurt", "Virginia"],
      },
    }),
    200,
  );
  expect(set.choices).toEqual(["Frankfurt", "Virginia"]);
  await json(
    await request("POST", "/api/v1/import", { json: imported("Done") }),
    200,
  );
  expect(
    await json(await request("GET", "/api/v1/items/IWT-1"), 200),
  ).toMatchObject({
    status: "done",
    waitingOn: null,
    ask: null,
    waitingSince: null,
    waitingSetBy: null,
    choices: null,
  });
});

/** A product and `count` todos in it, each waiting on `name`, oldest ask first. */
async function waitingTodos(name: string, who: string, count: number) {
  const product = await json(
    await request("POST", "/api/v1/products", {
      json: { key: projectKey(), name: `waits of ${name}` },
    }),
    201,
  );
  const keys: string[] = [];
  for (let i = 0; i < count; i++) {
    const todo = await json(
      await request("POST", "/api/v1/items", {
        json: { type: "todo", product: product.key, title: `todo ${i}` },
      }),
      201,
    );
    keys.push(todo.key);
  }
  await atFakeTimeAsync(
    keys.map(
      (key) => () =>
        request("PATCH", `/api/v1/items/${key}`, {
          json: { waiting_on: who, ask: "Look at this" },
        }),
    ),
  );
  return { product, keys };
}

test("GET /items?waiting_on with a blank name is a 422 naming the problem, not an empty list", async () => {
  const res = await request("GET", "/api/v1/items?waiting_on=%20%20");
  const body = await json(res, 422);
  expect(body.error.message).toBe(
    "waiting_on is blank: send the name of a person items wait on, like Justin",
  );
});

test("GET /items?waiting_on lists only the products the key reaches", async () => {
  const mine = await waitingTodos("scoped mine", "Reach Rowan", 1);
  await waitingTodos("scoped other", "Reach Rowan", 1);
  const scoped = createBot(db, "reach scoped", {
    scope: { products: [mine.product.key] },
  });
  const seen = await json(
    await request("GET", "/api/v1/items?waiting_on=reach%20rowan", {
      key: scoped.key,
    }),
    200,
  );
  expect(seen.items.map((i: Body) => i.key)).toEqual(mine.keys);
  const all = await json(
    await request("GET", "/api/v1/items?waiting_on=reach%20rowan"),
    200,
  );
  expect(all.items).toHaveLength(2);
});

test("GET /items?waiting_on pages with the filter: each page holds only that name's items and none repeats", async () => {
  const { keys } = await waitingTodos("paged", "Page Pat", 3);
  await waitingTodos("paged noise", "Not Pat", 1);
  const seen: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const page: Body = await json(
      await request(
        "GET",
        `/api/v1/items?waiting_on=page%20pat&limit=2${cursor ? `&cursor=${cursor}` : ""}`,
      ),
      200,
    );
    seen.push(...page.items.map((i: Body) => i.key));
    cursor = page.nextCursor;
    pages++;
  } while (cursor && pages < 5);
  expect(pages).toBe(2);
  expect([...seen].sort()).toEqual([...keys].sort());
});

test("PATCH /items/{key} with waitingOn instead of waiting_on is a 422 that names the argument", async () => {
  const { keys } = await waitingTodos("camel", "Cam Cleo", 1);
  const body = await json(
    await request("PATCH", `/api/v1/items/${keys[0]}`, {
      json: { waitingOn: "Justin", ask: "Pick a region" },
    }),
    422,
  );
  expect(body.error.message).toContain(
    "the argument is waiting_on, so send waiting_on instead; waitingOn is the field items answer with",
  );
});

test("GET /items?waiting_on ignores the case of A-Z only: zed finds Zed, émile does not find Émile", async () => {
  const product = await json(
    await request("POST", "/api/v1/products", {
      json: { key: projectKey(), name: "rest fold" },
    }),
    201,
  );
  const keys: string[] = [];
  for (const name of ["Zed", "Émile"]) {
    const todo = await json(
      await request("POST", "/api/v1/items", {
        json: { type: "todo", product: product.key, title: name },
      }),
      201,
    );
    await json(
      await request("PATCH", `/api/v1/items/${todo.key}`, {
        json: { waiting_on: name, ask: "Look" },
      }),
      200,
    );
    keys.push(todo.key);
  }
  const keysFor = async (name: string) =>
    (
      await json(
        await request(
          "GET",
          `/api/v1/items?waiting_on=${encodeURIComponent(name)}`,
        ),
        200,
      )
    ).items.map((i: Body) => i.key);
  expect(await keysFor("zED")).toEqual([keys[0]]);
  expect(await keysFor("Émile")).toEqual([keys[1]]);
  expect(await keysFor("émile")).toEqual([]);
});

test("a waiting create stored before asks had choices replays its item when retried, with choices null", async () => {
  const product = await json(
    await request("POST", "/api/v1/products", {
      json: { key: projectKey(), name: "rest replays" },
    }),
    201,
  );
  const create = (key: string) =>
    request("POST", "/api/v1/items", {
      headers: { "Idempotency-Key": key },
      json: {
        type: "todo",
        product: product.key,
        title: "pick a region",
        waiting_on: "Justin",
        ask: "Pick a region",
      },
    });
  const first = await json(await create("with choices"), 201);
  const stored = db
    .select()
    .from(idempotencyKey)
    .where(eq(idempotencyKey.key, "with choices"))
    .get();
  if (!stored) throw new Error("the create stored no result");
  const { choices, ...item } = stored.response as Body;
  expect(choices).toBeNull();
  // the request issue.create hashed, and the item it stored, before migration 0032
  db.transaction((tx) =>
    storeResult(
      tx,
      bot.actor.id,
      {
        key: "before choices",
        scope: "issue.create",
        request: {
          type: "todo",
          productId: product.id,
          title: "pick a region",
          description: "",
          estimate: null,
          priority: 0,
          externalRef: null,
          labels: [],
          links: [],
          waitingOn: "Justin",
          ask: "Pick a region",
        },
      },
      item,
    ),
  );
  const count = () => db.select({ id: issue.id }).from(issue).all().length;
  const before = count();

  const again = await json(await create("before choices"), 201);
  expect(again).toEqual({ ...first, choices: null });
  expect(count()).toBe(before);
});

test("POST /items refuses a note with a wait and creates nothing", async () => {
  const product = await json(
    await request("POST", "/api/v1/products", {
      json: { key: projectKey(), name: "rest notes" },
    }),
    201,
  );
  const refused = await json(
    await request("POST", "/api/v1/items", {
      json: {
        type: "note",
        product: product.key,
        title: "never",
        waiting_on: "Justin",
        ask: "Pick a region",
      },
    }),
    422,
  );
  expect(refused.error.message).toContain(
    "a note never waits on anyone, since nobody has to act on it",
  );
  const notes = await json(
    await request("GET", `/api/v1/items?product=${product.key}&type=note`),
    200,
  );
  expect(notes.items).toEqual([]);
});
