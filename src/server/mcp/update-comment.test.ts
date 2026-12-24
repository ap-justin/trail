import { expect, test } from "vitest";
import type { ItemNotice } from "../events/bus.js";
import { createBot, type KeyScopeInput } from "../service/keys.js";
import { projectKey, setupTestApp } from "../test-app.js";
import { type Body, mcpClients } from "./test-client.js";

const { app, db, bus, published } = setupTestApp();
const { connect, call, callError } = mcpClients(app);

async function bot(name: string, scope?: KeyScopeInput) {
  const made = createBot(db, name, { scope });
  return { ...made, client: await connect(made.key) };
}

/** A bot that owns one new product with a todo in it. */
async function productBot(name: string) {
  const made = await bot(name);
  const key = projectKey();
  await call(made.client, "create_product", { key, name });
  const todo = await call(made.client, "add_todo", { title: "fix the export" });
  return { ...made, product: key, todo };
}

type Client = Awaited<ReturnType<typeof connect>>;
const comments = async (client: Client, item: string) =>
  (await call(client, "list_comments", { item })).items.map((c: Body) => ({
    id: c.id,
    body: c.body,
  }));
const statusOf = async (client: Client, item: string) =>
  (await call(client, "get_item", { item })).status;
const itemInbox = async (client: Client) =>
  (await call(client, "list_inbox", { includeItems: true })).items.filter(
    (i: Body) => i.kind === "item",
  );

test("update_item with comment posts it and saves the change, and the confirmation names the comment", async () => {
  const { client, actor, todo } = await productBot("Ada");
  const before = published.length;
  const done = await call(client, "update_item", {
    item: todo.key,
    status: "done",
    comment: "shipped in 1.2",
  });
  expect(done).toMatchObject({ key: todo.key, status: "done" });
  expect(await comments(client, todo.key)).toEqual([
    { id: done.commentId, body: "shipped in 1.2" },
  ]);
  // each event as add_comment and a plain update record it, the comment first
  expect(
    published
      .slice(before)
      .map(({ actorId, action, subjectId, payload }) => [
        actorId,
        action,
        subjectId,
        payload,
      ]),
  ).toEqual([
    [
      actor.id,
      "comment.created",
      done.commentId,
      { issueId: todo.id, body: "shipped in 1.2", externalRef: null },
    ],
    [
      actor.id,
      "issue.updated",
      todo.id,
      { status: { from: "open", to: "done" } },
    ],
  ]);
});

test("comment alone posts it and changes nothing else on the item", async () => {
  const { client, todo } = await productBot("Bea");
  const before = published.length;
  const noted = await call(client, "update_item", {
    item: todo.key,
    comment: "still looking",
  });
  expect(await comments(client, todo.key)).toEqual([
    { id: noted.commentId, body: "still looking" },
  ]);
  expect(published.slice(before).map((e) => e.action)).toEqual([
    "comment.created",
  ]);
});

test("an update that is refused posts no comment, and a comment that is refused saves no change", async () => {
  const { client, todo } = await productBot("Cy");
  const outsider = await bot("Cy's outsider");
  const before = published.length;
  // found out only while the change is written, after the comment
  expect(
    await callError(outsider.client, "update_item", {
      item: todo.key,
      status: "canceled",
      comment: "not needed",
    }),
  ).toMatch(/^forbidden: .*only Cy or the bot that filed it cancels it/);
  expect(
    await callError(client, "update_item", {
      item: todo.key,
      status: "done",
      comment: "  \n ",
    }),
  ).toMatch(/comment must not be empty/);
  expect(await comments(client, todo.key)).toEqual([]);
  expect(await statusOf(client, todo.key)).toBe("open");
  expect(published.length).toBe(before);
});

test("a key that may comment on an item but not change it gets the refusal the change alone gets, and nothing is posted", async () => {
  const { client, product, todo } = await productBot("Dot");
  const neighbor = await productBot("Dot's neighbor");
  await call(client, "create_project", {
    name: "Dot shared",
    slug: "dot-shared",
    products: [product, neighbor.product],
  });
  await call(client, "add_to_project", {
    project: "dot-shared",
    items: [todo.key],
  });
  // reads Dot's todo only through the project the two products share
  const visitor = await bot("Dot's visitor", { products: [neighbor.product] });
  const refusal = await callError(visitor.client, "update_item", {
    item: todo.key,
    status: "in_progress",
    comment: "on it",
  });
  expect(refusal).toBe(
    await callError(visitor.client, "update_item", {
      item: todo.key,
      status: "in_progress",
    }),
  );
  expect(refusal).toMatch(/^forbidden_scope/);
  expect(await comments(client, todo.key)).toEqual([]);
  // the same key does comment on it
  await call(visitor.client, "add_comment", { item: todo.key, body: "on it" });
  expect(await comments(client, todo.key)).toHaveLength(1);
});

test("a key without the comments action changes an item but is refused a comment with the change", async () => {
  const { client, todo } = await productBot("Eli");
  const editor = await bot("Eli's editor", { actions: ["read", "issues"] });
  expect(
    await callError(editor.client, "update_item", {
      item: todo.key,
      priority: 1,
      comment: "urgent",
    }),
  ).toMatch(/^forbidden.*comments/);
  expect((await call(client, "get_item", { item: todo.key })).priority).toBe(0);
  await call(editor.client, "update_item", { item: todo.key, priority: 1 });
  expect((await call(client, "get_item", { item: todo.key })).priority).toBe(1);
});

test("a retry with the same idempotency_key posts the comment once and gets the first answer", async () => {
  const { client, todo } = await productBot("Flo");
  const update = {
    item: todo.key,
    status: "done",
    comment: "shipped",
    idempotency_key: "flo-done",
  };
  const first = await call(client, "update_item", update);
  const other = await call(client, "add_todo", { title: "another" });
  const events = published.length;
  expect(await call(client, "update_item", update)).toEqual(first);
  expect(await comments(client, todo.key)).toEqual([
    { id: first.commentId, body: "shipped" },
  ]);
  expect(published.length).toBe(events);
  expect(
    await callError(client, "update_item", { ...update, comment: "changed" }),
  ).toMatch(/idempotency key "flo-done" was already used/);
  expect(
    await callError(client, "update_item", { ...update, item: other.key }),
  ).toMatch(/idempotency key "flo-done" was already used/);
  expect(await comments(client, other.key)).toEqual([]);
});

test("the filer gets one inbox entry and one wake for a comment that ends the issue, saying it ended", async () => {
  const { client, product } = await productBot("Gus");
  const filer = await bot("Gus's filer");
  const filed = await call(filer.client, "file_issue", {
    product,
    title: "export drops rows",
  });
  const wakes: ItemNotice[] = [];
  const stop = bus.subscribeItems((notice) => wakes.push(notice));
  try {
    await call(client, "update_item", {
      item: filed.key,
      status: "done",
      comment: "fixed: it flushes now",
    });
  } finally {
    stop();
  }
  const inbox = await itemInbox(filer.client);
  expect(inbox).toMatchObject([{ reason: "ended" }]);
  expect(wakes.filter((w) => w.recipientId === filer.actor.id)).toEqual([
    { id: inbox[0].id, recipientId: filer.actor.id },
  ]);
});

test("a comment that hands a todo over reaches the bot it was taken from and the one it goes to", async () => {
  const { client, todo } = await productBot("Ivy");
  const from = await bot("Ivy's first");
  const to = await bot("Ivy's second");
  await call(client, "update_item", {
    item: todo.key,
    assignee: from.actor.id,
  });
  const [assigned] = await itemInbox(from.client);
  await call(from.client, "mark_read", { noticeIds: [assigned.id] });

  await call(client, "update_item", {
    item: todo.key,
    assignee: to.actor.id,
    comment: "moving this over, please stop work",
  });
  expect(await itemInbox(from.client)).toMatchObject([{ reason: "comment" }]);
  expect(await itemInbox(to.client)).toMatchObject([{ reason: "assigned" }]);
});

test("a bot mentioned in the comment hears of it, and follows the item from then on", async () => {
  const { client, todo } = await productBot("Hal");
  const reader = await bot("Reader Ray");
  await call(client, "update_item", {
    item: todo.key,
    status: "in_progress",
    comment: "@Reader Ray can you check the numbers?",
  });
  expect(await itemInbox(reader.client)).toMatchObject([{ reason: "mention" }]);
  await call(client, "add_comment", { item: todo.key, body: "any news?" });
  expect(await itemInbox(reader.client)).toMatchObject([{ reason: "comment" }]);
});
