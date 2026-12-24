import { expect, test } from "vitest";
import { createParkedWorker } from "../parked/worker.js";
import { createService } from "../service/index.js";
import { createBot } from "../service/keys.js";
import { projectKey, setupTestApp } from "../test-app.js";
import { type Body, mcpClients } from "./test-client.js";

const { app, db, bus, webhooks, pullRequests } = setupTestApp();
const { connect, call } = mcpClients(app);
const service = createService({ db, bus, webhooks, pullRequests });

const HOUR = 3_600_000;

test("a bot parks its todo over MCP, sees it in short rows only while parked, and gets one due entry", async () => {
  const client = await connect(createBot(db, "Parker").key);
  await call(client, "create_product", { key: projectKey(), name: "parks" });
  const parked = await call(client, "add_todo", { title: "check the price" });
  const other = await call(client, "add_todo", { title: "go on" });
  const until = Date.now() + HOUR;
  const parkedUntil = new Date(until).toISOString();

  const answer = await call(client, "update_item", {
    item: parked.key,
    parked_until: parkedUntil,
    parked_reason: "The price check runs then",
  });
  expect(answer).toMatchObject({
    key: parked.key,
    workflowState: "parked",
    parkedUntil,
    parkedReason: "The price check runs then",
  });

  const rows = async (args: Body = {}) =>
    (await call(client, "list_items", args)).items as Body[];
  const all = await rows();
  expect(all.find((r) => r.key === parked.key)).toMatchObject({ parkedUntil });
  expect(all.find((r) => r.key === other.key)).not.toHaveProperty(
    "parkedUntil",
  );
  expect((await rows({ ready: true })).map((r) => r.key)).toEqual([other.key]);
  expect((await rows({ workflow_state: "parked" })).map((r) => r.key)).toEqual([
    parked.key,
  ]);
  expect(await call(client, "get_item", { item: other.key })).toMatchObject({
    parkedUntil: null,
    parkedReason: null,
    parkedBy: null,
  });

  const pass = () => createParkedWorker({ service, now: () => until }).tick();
  await pass();
  await pass();
  const inbox = await call(client, "list_inbox", { includeItems: true });
  expect(inbox.items).toMatchObject([
    { kind: "item", key: parked.key, reason: "due" },
  ]);
  expect((await rows()).find((r) => r.key === parked.key)).not.toHaveProperty(
    "parkedUntil",
  );
});
