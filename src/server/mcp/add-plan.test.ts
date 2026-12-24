import { asc, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { issue, projectItem } from "../db/schema.js";
import { createBot } from "../service/keys.js";
import { setProductOwner } from "../service/product-admin.js";
import { projectKey, setupTestApp } from "../test-app.js";
import { type Body, mcpClients } from "./test-client.js";

const { app, db, bus, published } = setupTestApp();
const { connect, call, callError } = mcpClients(app);

/** A bot that owns one new product, with an MCP client. */
async function productBot(name: string) {
  const made = createBot(db, name);
  const client = await connect(made.key);
  const key = projectKey();
  const product = await call(client, "create_product", { key, name });
  return { ...made, client, product, key };
}

const titles = (productId: string) =>
  db
    .select({ title: issue.title })
    .from(issue)
    .where(eq(issue.productId, productId))
    .orderBy(issue.number)
    .all()
    .map((row) => row.title);

const step = (ref: string, rest: Body = {}) => ({
  ref,
  title: `do ${ref}`,
  ...rest,
});

test("add_plan creates its steps in the order sent, each waiting for the steps and items it names", async () => {
  const { client, key } = await productBot("Ada");
  const existing = await call(client, "add_todo", { title: "pick a region" });

  const plan = await call(client, "add_plan", {
    steps: [
      step("ship", { dependsOn: ["schema", "api"] }),
      step("schema"),
      step("api", { dependsOn: ["schema", existing.key] }),
    ],
  });

  expect(plan).toEqual({
    items: [
      {
        ref: "ship",
        key: `${key}-2`,
        title: "do ship",
        workflowState: "blocked",
      },
      {
        ref: "schema",
        key: `${key}-3`,
        title: "do schema",
        workflowState: "ready",
      },
      {
        ref: "api",
        key: `${key}-4`,
        title: "do api",
        workflowState: "blocked",
      },
    ],
  });
  const dependsOn = async (item: string) =>
    (await call(client, "get_item", { item })).dependsOn
      .map((d: Body) => d.key)
      .sort();
  expect(await dependsOn(`${key}-2`)).toEqual([`${key}-3`, `${key}-4`]);
  expect(await dependsOn(`${key}-3`)).toEqual([]);
  expect(await dependsOn(`${key}-4`)).toEqual([`${key}-1`, `${key}-3`]);
});

test("a step keeps every field it sends, and one without an assignee goes to the product's owner", async () => {
  const { client, key, actor } = await productBot("Bea");
  const worker = createBot(db, "Bea's worker").actor;
  await call(client, "add_plan", {
    steps: [
      step("schema", {
        description: "two tables",
        priority: 2,
        estimate: 3,
        labels: ["backend"],
        links: ["https://example.com/spec"],
        assignee: "Bea's worker",
      }),
      step("api"),
    ],
  });
  expect(await call(client, "get_item", { item: `${key}-1` })).toMatchObject({
    type: "todo",
    status: "open",
    title: "do schema",
    description: "two tables",
    priority: 2,
    estimate: 3,
    labels: ["backend"],
    links: [
      { url: "https://example.com/spec", title: "https://example.com/spec" },
    ],
    assigneeId: worker.id,
  });
  expect(await call(client, "get_item", { item: `${key}-2` })).toMatchObject({
    assigneeId: actor.id,
  });
});

test("with project, every step joins it after what is there, in the order sent", async () => {
  const { client, key, product } = await productBot("Cy");
  await call(client, "create_project", {
    name: "Cy launch",
    slug: "cy-launch",
    products: [key],
  });
  await call(client, "add_todo", { title: "already in" });
  await call(client, "add_to_project", {
    project: "cy-launch",
    items: [`${key}-1`],
  });
  const before = published.length;
  await call(client, "add_plan", {
    project: "cy-launch",
    steps: [step("one"), step("two")],
  });
  expect(published.slice(before).map((e) => [e.action, e.payload.key])).toEqual(
    [
      ["issue.created", `${key}-2`],
      ["issue.created", `${key}-3`],
      ["project.item_added", `${key}-2`],
      ["project.item_added", `${key}-3`],
    ],
  );
  const inOrder = db
    .select({ number: issue.number })
    .from(projectItem)
    .innerJoin(issue, eq(issue.id, projectItem.issueId))
    .where(eq(issue.productId, product.id))
    .orderBy(asc(projectItem.position))
    .all();
  expect(inOrder.map((row) => `${key}-${row.number}`)).toEqual([
    `${key}-1`,
    `${key}-2`,
    `${key}-3`,
  ]);
});

test("a plan records one created event per step and wakes each step's new assignee, as single todos do", async () => {
  const { client, product } = await productBot("Dot");
  const worker = createBot(db, "Dot's worker").actor;
  const wakes: string[] = [];
  const stop = bus.subscribeItems(({ recipientId }) => wakes.push(recipientId));
  const before = published.length;
  try {
    await call(client, "add_plan", {
      steps: [
        step("one", { assignee: worker.id }),
        step("two", { assignee: worker.id }),
        step("mine"),
      ],
    });
  } finally {
    stop();
  }
  const events = published.slice(before);
  expect(events.map((e) => [e.action, e.payload.title])).toEqual([
    ["issue.created", "do one"],
    ["issue.created", "do two"],
    ["issue.created", "do mine"],
  ]);
  expect(events.map((e) => e.productId)).toEqual([
    product.id,
    product.id,
    product.id,
  ]);
  expect(wakes).toEqual([worker.id, worker.id]);
});

test("a refused step names its ref and the reason, and nothing of the plan is saved", async () => {
  const { product, key } = await productBot("Eli");
  const hidden = await productBot("Eli's neighbor");
  await call(hidden.client, "add_todo", { title: "secret" });
  // reads and writes its own product only
  const scoped = createBot(db, "Eli scoped", { scope: { products: [key] } });
  setProductOwner(db, key, scoped.actor.id);
  const own = await connect(scoped.key);

  const refusals: [Body[], RegExp][] = [
    [
      [step("a"), step("b", { dependsOn: ["c"] })],
      /step "b": dependsOn names "c", which is no step's ref in this plan/,
    ],
    [
      [
        step("a", { dependsOn: ["c"] }),
        step("b", { dependsOn: ["a"] }),
        step("c", { dependsOn: ["b"] }),
      ],
      /step "a": dependsOn closes a loop, a → c → b → a/,
    ],
    [
      [step("a", { dependsOn: ["a"] })],
      /step "a": dependsOn closes a loop, a → a/,
    ],
    [[step("a"), step("a")], /step "a": two steps have this ref/],
    [
      [step("a"), step("TRL-1")],
      /step "TRL-1": a ref can't look like an item key/,
    ],
    [
      [step("a"), step("b", { dependsOn: [`${hidden.key}-1`] })],
      new RegExp(
        `step "b": dependsOn names ${hidden.key}-1, which this key doesn't reach or which doesn't exist`,
      ),
    ],
    // the key the plan's own first step is about to get
    [
      [step("a"), step("b", { dependsOn: [`${key}-1`] })],
      new RegExp(`step "b": dependsOn names ${key}-1, which`),
    ],
    [
      [step("a"), step("b", { assignee: "nobody by this name" })],
      /step "b": .*nobody by this name/,
    ],
    [
      [step("a"), step("b", { links: ["https://x.test", "https://x.test"] })],
      /step "b": links lists https:\/\/x\.test twice/,
    ],
    [[step("a"), step("b", { title: "  " })], /step "b": title/],
  ];
  const events = published.length;
  for (const [steps, reason] of refusals) {
    expect(await callError(own, "add_plan", { steps })).toMatch(reason);
  }
  expect(titles(product.id)).toEqual([]);
  expect(published.length).toBe(events);

  const ok = await call(own, "add_plan", { steps: [step("a")] });
  expect(ok.items[0].key).toBe(`${key}-1`);
});

test("a plan that fails once its todos are written leaves no todo, no event and no gap in the numbers", async () => {
  const { client, product, key } = await productBot("Flo");
  const plan = {
    idempotency_key: "flo-plan",
    steps: [step("a"), step("b", { dependsOn: ["a"] })],
  };
  const events = published.length;
  // dependencies are written after every todo is
  db.$client.exec(
    "CREATE TRIGGER disk_full BEFORE INSERT ON issue_dependency BEGIN SELECT RAISE(ABORT, 'disk full'); END",
  );
  try {
    await callError(client, "add_plan", plan);
  } finally {
    db.$client.exec("DROP TRIGGER disk_full");
  }
  expect(titles(product.id)).toEqual([]);
  expect(published.length).toBe(events);

  const { items } = await call(client, "add_plan", plan);
  expect(items.map((i: Body) => i.key)).toEqual([`${key}-1`, `${key}-2`]);
});

test("a plan takes 1 to 50 steps", async () => {
  const { client, product } = await productBot("Gus");
  const steps = Array.from({ length: 51 }, (_, i) => step(`s${i}`));
  expect(await callError(client, "add_plan", { steps: [] })).toMatch(/steps/);
  expect(await callError(client, "add_plan", { steps })).toMatch(/50/);
  expect(titles(product.id)).toEqual([]);
  // the longest chain a plan can hold: each step waits for the one before
  const chain = steps
    .slice(1)
    .map((s, i) => (i === 0 ? s : { ...s, dependsOn: [`s${i}`] }));
  const { items } = await call(client, "add_plan", { steps: chain });
  expect(items.map((i: Body) => i.workflowState)).toEqual([
    "ready",
    ...Array(49).fill("blocked"),
  ]);
});

test("only the product's own bot adds a plan, with the refusal add_todo gives", async () => {
  const { product, key } = await productBot("Hal");
  const outsider = await connect(createBot(db, "Hal's outsider").key);
  const refusal = await callError(outsider, "add_plan", {
    product: key,
    steps: [step("a")],
  });
  expect(refusal).toMatch(/^forbidden: /);
  expect(refusal).toBe(
    await callError(outsider, "add_todo", { product: key, title: "a" }),
  );
  expect(titles(product.id)).toEqual([]);
});

test("a plan retried with its idempotency_key returns the first plan and creates nothing more", async () => {
  const { client, product } = await productBot("Ida");
  const plan = {
    idempotency_key: "ida-plan",
    steps: [step("a"), step("b", { dependsOn: ["a"] })],
  };
  const first = await call(client, "add_plan", plan);
  const events = published.length;
  expect(await call(client, "add_plan", plan)).toEqual(first);
  expect(titles(product.id)).toEqual(["do a", "do b"]);
  expect(published.length).toBe(events);
  expect(
    await callError(client, "add_plan", { ...plan, steps: [step("a")] }),
  ).toMatch(/idempotency key "ida-plan" was already used/);
  expect(titles(product.id)).toEqual(["do a", "do b"]);
});

test("a key that reaches the product only through a project is told a plan needs one that lists it", async () => {
  const { client, product, key } = await productBot("Kim");
  await call(client, "create_project", {
    name: "Kim launch",
    slug: "kim-launch",
    products: [key],
  });
  const guest = createBot(db, "Kim's guest", {
    scope: { projects: ["kim-launch"] },
  });
  expect(
    await callError(await connect(guest.key), "add_plan", {
      product: key,
      steps: [step("a")],
    }),
  ).toMatch(new RegExp(`a plan to it needs a key that lists ${key}`));
  expect(titles(product.id)).toEqual([]);
});
