import { expect, test } from "vitest";
import { setupTestApp } from "../test-app.js";
import { mcpClients } from "./test-client.js";

const { app, bot } = setupTestApp();
const { connect, call } = mcpClients(app);

// biome-ignore lint/suspicious/noExplicitAny: loose tool replies for field checks
type Reply = Record<string, any>;

test("MCP tools manage item dependencies, ready queries, project ordering and live workflow", async () => {
  const client = await connect(bot.key);

  await call(client, "create_product", { key: "MWF", name: "MCP Flow" });
  const proj = (await call(client, "create_project", {
    name: "MCP Workflow",
    slug: "mcp-workflow",
    products: ["MWF"],
  })) as Reply;

  const first = (await call(client, "add_todo", {
    product: "MWF",
    title: "Design schema",
  })) as Reply;
  const second = (await call(client, "add_todo", {
    product: "MWF",
    title: "Build API",
    dependsOn: [first.key],
  })) as Reply;
  const third = (await call(client, "add_todo", {
    product: "MWF",
    title: "Write copy",
  })) as Reply;
  expect(first.workflowState).toBe("ready");
  expect(second.workflowState).toBe("blocked");
  expect(second.blockedBy.map((b: Reply) => b.key)).toEqual([first.key]);

  await call(client, "add_to_project", {
    project: proj.slug,
    items: [second.key, first.key, third.key],
  });

  const ordered = (await call(client, "order_project_items", {
    project: proj.slug,
    items: [third.key, first.key],
  })) as Reply;
  expect(ordered.workflow.counts).toEqual({
    done: 0,
    inProgress: 0,
    ready: 2,
    blocked: 1,
    waitingOn: 0,
  });
  expect(
    ordered.workflow.steps.map((s: Reply) => [s.step, s.stage, s.key]),
  ).toEqual([
    [1, 1, third.key],
    [2, 1, first.key],
    [3, 2, second.key],
  ]);

  const readyOnly = (await call(client, "list_items", {
    project: proj.slug,
    ready: true,
  })) as Reply;
  expect(readyOnly.items.map((i: Reply) => i.key).sort()).toEqual([
    first.key,
    third.key,
  ]);

  // Complete first -> second becomes ready
  await call(client, "update_item", { item: first.key, status: "done" });
  const readyAfter = (await call(client, "list_items", {
    project: proj.slug,
    ready: true,
  })) as Reply;
  expect(readyAfter.items.map((i: Reply) => i.key).sort()).toEqual([
    second.key,
    third.key,
  ]);

  const read = (await call(client, "get_project", {
    project: proj.slug,
  })) as Reply;
  expect(read.workflow.counts).toEqual({
    done: 1,
    inProgress: 0,
    ready: 2,
    blocked: 0,
    waitingOn: 0,
  });
  // the done step is only counted, and the others keep their numbers
  expect(
    read.workflow.steps.map((s: Reply) => [s.step, s.stage, s.key]),
  ).toEqual([
    [1, 1, third.key],
    [3, 2, second.key],
  ]);
});
