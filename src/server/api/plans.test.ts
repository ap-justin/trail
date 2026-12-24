import { expect, test } from "vitest";
import { projectKey, setupTestApp } from "../test-app.js";

const { app, bot, addBot, request } = setupTestApp();

// biome-ignore lint/suspicious/noExplicitAny: loose response bodies for field reads
type Body = Record<string, any>;

async function send(
  method: string,
  path: string,
  json?: unknown,
  { key = bot.key, idempotencyKey = "" } = {},
): Promise<{ status: number; body: Body }> {
  const res = await app.request(`/api/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      ...(idempotencyKey && { "idempotency-key": idempotencyKey }),
    },
    body: JSON.stringify(json),
  });
  return { status: res.status, body: (await res.json()) as Body };
}

async function newProduct(): Promise<string> {
  const key = projectKey();
  const { status } = await send("POST", "/products", { key, name: key });
  expect(status).toBe(201);
  return key;
}

const titles = async (product: string) =>
  (
    (await (
      await request("GET", `/api/v1/items?product=${product}`)
    ).json()) as Body
  ).items.map((item: Body) => item.title);

test("POST /plans creates the steps in order, and a retry with its Idempotency-Key answers the same without a second set", async () => {
  const product = await newProduct();
  const plan = {
    product,
    steps: [
      { ref: "ship", title: "Ship it", dependsOn: ["build"] },
      { ref: "build", title: "Build it" },
    ],
  };
  const first = await send("POST", "/plans", plan, { idempotencyKey: "plan" });
  expect(first).toEqual({
    status: 201,
    body: {
      items: [
        {
          ref: "ship",
          key: `${product}-1`,
          title: "Ship it",
          workflowState: "blocked",
        },
        {
          ref: "build",
          key: `${product}-2`,
          title: "Build it",
          workflowState: "ready",
        },
      ],
    },
  });
  expect(
    await send("POST", "/plans", plan, { idempotencyKey: "plan" }),
  ).toEqual(first);
  expect((await titles(product)).sort()).toEqual(["Build it", "Ship it"]);
});

test("POST /plans refuses a plan it cannot create whole with a 422, and one from a bot that does not own the product with a 403", async () => {
  const product = await newProduct();
  const steps = [{ ref: "build", title: "Build it" }];
  const cycle = await send("POST", "/plans", {
    product,
    steps: [...steps, { ref: "ship", title: "Ship it", dependsOn: ["ship"] }],
  });
  expect(cycle.status).toBe(422);
  expect(cycle.body.error.message).toContain('"ship"');

  const outsider = await send(
    "POST",
    "/plans",
    { product, steps },
    { key: addBot("Outsider").key },
  );
  expect(outsider.status).toBe(403);
  expect(await titles(product)).toEqual([]);
});
