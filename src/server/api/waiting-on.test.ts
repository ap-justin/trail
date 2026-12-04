import { expect, test } from "vitest";
import { projectKey, setupTestApp } from "../test-app.js";

const { bot, request } = setupTestApp();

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
      json: { waiting_on: "Justin", ask: "Pick a region" },
    }),
    200,
  );
  const wait = {
    waitingOn: "Justin",
    ask: "Pick a region",
    waitingSince: set.waitingSince,
    waitingSetBy: bot.actor.id,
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
    ]),
  );
  expect(schemas.ItemUpdate?.properties).toMatchObject({
    waiting_on: { type: ["string", "null"], maxLength: 60 },
    ask: { type: "string", maxLength: 280 },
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
  await json(
    await request("PATCH", "/api/v1/items/IWT-1", {
      json: { waiting_on: "Justin", ask: "Pick a region" },
    }),
    200,
  );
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
  });
});
