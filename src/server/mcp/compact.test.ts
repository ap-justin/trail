import { expect, test } from "vitest";
import { createBot } from "../service/keys.js";
import { atFakeTimeAsync, projectKey, setupTestApp } from "../test-app.js";
import { type Body, mcpClients } from "./test-client.js";

const { app, db } = setupTestApp();
const { connect, call, callError } = mcpClients(app);

const iso = expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);

/** A bot with a product of its own and an MCP client. */
async function productBot(name: string) {
  const made = createBot(db, name);
  const client = await connect(made.key);
  const product = await call(client, "create_product", {
    key: projectKey(),
    name: `${name}'s product`,
  });
  return { ...made, client, product };
}

test("list_items answers short rows by default, and each item whole with full", async () => {
  const { client, product } = await productBot("Ida");
  const slug = "ida-launch";
  await call(client, "create_project", { name: "Launch", slug });
  const [blocker, item] = await atFakeTimeAsync([
    () => call(client, "add_todo", { title: "first" }),
    () =>
      call(client, "add_todo", {
        title: "second",
        description: `Why\n\n${"long ".repeat(100)}`,
        priority: 2,
      }),
  ]);
  await call(client, "add_to_project", { project: slug, items: [item?.key] });
  await call(client, "update_item", {
    item: item?.key,
    addDependsOn: [blocker?.key],
    waiting_on: "Kim",
    ask: "Pick a region",
  });

  const { items } = await call(client, "list_items", { product: product.key });
  expect(items[0]).toEqual({
    key: item?.key,
    type: "todo",
    title: "second",
    status: "open",
    workflowState: "waiting_on",
    priority: 2,
    assignee: "Ida",
    waitingOn: "Kim",
    ask: "Pick a region",
    blockedBy: [blocker?.key],
    projects: [slug],
    updatedAt: iso,
    descriptionPreview: `Why ${"long ".repeat(39)}…`,
  });

  const whole = await call(client, "list_items", {
    product: product.key,
    full: true,
  });
  const { notes, notesCount, access, ...read } = await call(
    client,
    "get_item",
    { item: item?.key },
  );
  expect(whole.items[0]).toEqual(read);
});

test("a short row counts the blockers this key can't see, so a blocked item never reads as blocked by nothing", async () => {
  const mine = await productBot("Jon");
  const theirs = await productBot("Kai");
  const hidden = await call(theirs.client, "add_todo", { title: "hidden" });
  const item = await call(mine.client, "add_todo", { title: "held" });
  await call(mine.client, "update_item", {
    item: item.key,
    addDependsOn: [hidden.key],
  });
  const scoped = await connect(
    createBot(db, "Jon only", { scope: { products: [mine.product.key] } }).key,
  );
  const { items } = await call(scoped, "list_items", {
    product: mine.product.key,
  });
  expect(items).toEqual([
    expect.objectContaining({
      key: item.key,
      workflowState: "blocked",
      blockedBy: [],
      hiddenBlockers: 1,
    }),
  ]);
});

test("list_items takes query and several statuses together, as an array or set apart by commas", async () => {
  const { client, product } = await productBot("Lea");
  const [, moved, done] = await atFakeTimeAsync(
    ["ship a", "ship b", "ship c", "other"].map(
      (title) => () => call(client, "add_todo", { title }),
    ),
  );
  await call(client, "update_item", {
    item: moved?.key,
    status: "in_progress",
  });
  await call(client, "update_item", { item: done?.key, status: "done" });
  for (const status of [["open", "in_progress"], "open, in_progress"]) {
    const page = await call(client, "list_items", {
      product: product.key,
      query: "ship",
      status,
    });
    expect(page.items.map((i: Body) => i.title)).toEqual(["ship b", "ship a"]);
  }
  expect(await callError(client, "list_items", { status: ["shut"] })).toContain(
    'one, or several as an array or "open,in_progress"',
  );
});

test("update_item answers where the item stands and the fields sent, and the whole item with full", async () => {
  const { client } = await productBot("Mia");
  const { key } = await call(client, "add_todo", {
    title: "draft",
    description: "a long description nobody sent again",
  });
  const stands = {
    key,
    title: "draft",
    status: "in_progress",
    assignee: "Mia",
    workflowState: "in_progress",
    waitingOn: null,
    updatedAt: iso,
  };
  expect(
    await call(client, "update_item", {
      item: key,
      status: "in_progress",
      priority: 1,
      addLabels: ["api"],
    }),
  ).toEqual({ ...stands, priority: 1, labels: ["api"] });
  expect(
    await call(client, "update_item", { item: key, description: "rewritten" }),
  ).toEqual({ ...stands, description: "rewritten" });

  const { notes, notesCount, access, ...read } = await call(
    client,
    "get_item",
    { item: key },
  );
  expect(
    await call(client, "update_item", { item: key, priority: 1, full: true }),
  ).toEqual(read);
});

test("update_item's short answer still names the labels it left off", async () => {
  const owner = await productBot("Noa");
  const filer = await productBot("Oli");
  const filed = await call(filer.client, "file_issue", {
    product: owner.product.key,
    title: "report",
  });
  expect(
    await call(filer.client, "update_item", {
      item: filed.key,
      addLabels: ["made-up"],
    }),
  ).toMatchObject({ key: filed.key, labels: [], skippedLabels: ["made-up"] });
});

test("list_activity names who did what to which item, with long text cut, and events whole with full", async () => {
  const { client, product, actor } = await productBot("Pia");
  const item = await call(client, "add_todo", { title: "before" });
  await call(client, "add_comment", { item: item.key, body: "x".repeat(500) });
  await call(client, "update_item", {
    item: item.key,
    title: "after",
    description: "y".repeat(500),
  });

  const rows = async (args: Body = {}) =>
    (await call(client, "list_activity", { product: product.key, ...args }))
      .items as Body[];
  const about = {
    actor: "Pia",
    // the item as it stands now, whatever it was called then
    item: { key: item.key, title: "after" },
    product: product.key,
    projectSlug: null,
    createdAt: iso,
  };
  const [updated, commented, created] = await rows();
  expect(updated).toEqual({
    ...about,
    action: "issue.updated",
    payload: {
      title: { from: "before", to: "after" },
      description: { from: "", to: `${"y".repeat(199)}…` },
    },
  });
  expect(commented).toEqual({
    ...about,
    action: "comment.created",
    payload: { body: `${"x".repeat(199)}…` },
  });
  expect(created).toMatchObject({ ...about, action: "issue.created" });
  expect(created?.payload).not.toHaveProperty("title");

  const [, whole] = await rows({ full: true });
  expect(whole).toMatchObject({
    actorId: actor.id,
    subjectType: "comment",
    payload: { body: "x".repeat(500) },
  });
});

test("list_activity doesn't name an item this key no longer reaches", async () => {
  const owner = await productBot("Quinn");
  const slug = "quinn-shared";
  const item = await call(owner.client, "add_todo", { title: "lent" });
  await call(owner.client, "create_project", { name: "Shared", slug });
  await call(owner.client, "add_to_project", {
    project: slug,
    items: [item.key],
  });
  const reader = await connect(
    createBot(db, "Quinn's reader", { scope: { projects: [slug] } }).key,
  );
  const added = async () =>
    (await call(reader, "list_activity", { project: slug })).items.find(
      (e: Body) => e.action === "project.item_added",
    );
  expect((await added()).item).toEqual({ key: item.key, title: "lent" });

  await call(owner.client, "remove_from_project", {
    project: slug,
    items: [item.key],
  });
  await call(owner.client, "update_item", { item: item.key, title: "private" });
  const left = await added();
  expect(left.item).toBeNull();
  expect(JSON.stringify(left)).not.toContain("private");
});

test("list_bots answers what picks a bot by default, and its handler, label and photo with full", async () => {
  const { client, actor } = await productBot("Rae");
  await call(client, "set_my_title", { title: "Release manager" });
  const rowOf = async (args: Body = {}) =>
    (await call(client, "list_bots", { limit: 200, ...args })).items.find(
      (b: Body) => b.id === actor.id,
    );
  const short = {
    id: actor.id,
    name: "Rae",
    title: "Release manager",
    wakes: false,
  };
  expect(await rowOf()).toEqual(short);
  expect(await rowOf({ full: true })).toEqual({
    ...short,
    label: null,
    photoUrl: null,
    handler: null,
    wakeAdvice: expect.stringContaining("another way"),
  });
});

test("list_products answers what picks a product by default, and each product whole with full", async () => {
  const { client, product } = await productBot("Sam");
  const rowOf = async (args: Body = {}) =>
    (await call(client, "list_products", { limit: 200, ...args })).items.find(
      (p: Body) => p.key === product.key,
    );
  expect(await rowOf()).toEqual({
    key: product.key,
    name: "Sam's product",
    kind: "product",
    owner: "Sam",
  });
  expect(await rowOf({ full: true })).toEqual(product);
});

test("list_comments with order newest and a limit reads the last comments", async () => {
  const { client } = await productBot("Tia");
  const { key } = await call(client, "add_todo", { title: "talked about" });
  await atFakeTimeAsync(
    ["first", "second", "third"].map(
      (body) => () => call(client, "add_comment", { item: key, body }),
    ),
  );
  const page = await call(client, "list_comments", {
    item: key,
    order: "newest",
    limit: 2,
  });
  expect(page.items.map((c: Body) => c.body)).toEqual(["third", "second"]);
});

test("list_activity with since keeps only events from that moment on", async () => {
  const { client, product } = await productBot("Uma");
  const [, late] = await atFakeTimeAsync(
    ["early", "late"].map((title) => () => call(client, "add_todo", { title })),
    60_000,
  );
  const page = await call(client, "list_activity", {
    product: product.key,
    since: late?.createdAt,
  });
  const filed = page.items.filter((e: Body) => e.action === "issue.created");
  expect(filed.map((e: Body) => e.item.title)).toEqual(["late"]);
});
