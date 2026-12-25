import { expect, test } from "vitest";
import { createService } from "../service/index.js";
import { createBot } from "../service/keys.js";
import { projectKey, setupTestApp } from "../test-app.js";
import { type Body, mcpClients } from "./test-client.js";

const { app, db, bus, webhooks, pullRequests } = setupTestApp();
const { connect, call } = mcpClients(app);
const service = createService({ db, bus, webhooks, pullRequests });

const WEEK = 7 * 86_400_000;

test("a bot lists its quiet work over MCP and REST, and reads the notice of it", async () => {
  const { key } = createBot(db, "Quiet");
  const client = await connect(key);
  const product = projectKey();
  await call(client, "create_product", { key: product, name: "quiet" });
  const todo = async (title: string) => {
    const added = await call(client, "add_todo", { title });
    await call(client, "update_item", {
      item: added.key,
      status: "in_progress",
    });
    return added.key as string;
  };
  const quiet = await todo("Forgotten");
  const active = await todo("Under way");
  const discussed = await todo("Talked about");
  // as if nothing but the comment had happened to these two for a week
  db.$client
    .prepare("update issue set updated_at = ? where title <> 'Under way'")
    .run(Date.now() - WEEK);
  await call(client, "add_comment", { item: discussed, body: "Half done" });

  const keys = (page: Body) => (page.items as Body[]).map((r) => r.key);
  expect(keys(await call(client, "list_items", { quiet: true }))).toEqual([
    quiet,
  ]);
  expect(keys(await call(client, "list_items", { quiet: false }))).toEqual([
    discussed,
    active,
    quiet,
  ]);
  const rest = (query: string) =>
    app.request(`/api/v1/items?${query}`, {
      headers: { authorization: `Bearer ${key}` },
    });
  expect(keys((await (await rest("quiet=true")).json()) as Body)).toEqual([
    quiet,
  ]);
  const notes = await rest("quiet=true&type=note");
  expect(notes.status).toBe(422);

  service.nudgeQuiet(new Date());
  const inbox = await call(client, "list_inbox", { includeItems: true });
  expect(inbox.items).toMatchObject([
    { kind: "item", key: quiet, reason: "quiet" },
  ]);
});
