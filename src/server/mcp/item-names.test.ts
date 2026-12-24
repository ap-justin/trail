import { beforeAll, expect, test } from "vitest";
import { createBot } from "../service/keys.js";
import { projectKey, setupTestApp } from "../test-app.js";
import { type Body, mcpClients } from "./test-client.js";

const { app, db } = setupTestApp();
const { connect, call, callError } = mcpClients(app);

let client: Awaited<ReturnType<typeof connect>>;
let one: Body;
let two: Body;
beforeAll(async () => {
  client = await connect(createBot(db, "namer").key);
  const product = projectKey();
  await call(client, "create_product", { key: product, name: "names" });
  one = await call(client, "add_todo", { product, title: "one" });
  two = await call(client, "add_todo", { product, title: "two" });
  await call(client, "add_comment", { item: one.key, body: "on one" });
});

/** Each tool that takes `item`, with what else it needs and what its answer says of the item. */
const tools: [
  string,
  Body,
  (answer: Body) => unknown,
  (item: Body) => unknown,
][] = [
  ["get_item", {}, (a) => a.key, (i) => i.key],
  ["update_item", { priority: 2 }, (a) => a.key, (i) => i.key],
  ["add_comment", { body: "hi" }, (a) => a.issueId, (i) => i.id],
  ["list_comments", { limit: 1 }, (a) => a.items[0].issueId, (i) => i.id],
  ["unfollow_item", {}, (a) => a.following, () => false],
];

test.each(tools)(
  "%s takes key, id or issue for item",
  async (tool, rest, read, expected) => {
    for (const name of ["key", "id", "issue"]) {
      const answer = await call(client, tool, { [name]: one.key, ...rest });
      expect(read(answer), name).toBe(expected(one));
      expect(answer).not.toHaveProperty("deprecated");
    }
  },
);

test("item beside an alias is refused when the two differ, and taken when they match in any case", async () => {
  expect(
    await callError(client, "update_item", {
      item: one.key,
      key: two.key,
      priority: 3,
    }),
  ).toBe(
    `validation_failed: send item alone: item "${one.key}" and key "${two.key}" differ`,
  );
  expect(
    await call(client, "update_item", {
      item: one.key,
      key: one.key.toLowerCase(),
      priority: 3,
    }),
  ).toMatchObject({ key: one.key, priority: 3 });
});
