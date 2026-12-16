import { expect, test } from "vitest";
import { setupTestApp } from "../test-app.js";
import { mcpClients } from "./test-client.js";

const { app, bot } = setupTestApp();
const { connect, call } = mcpClients(app);

// biome-ignore lint/suspicious/noExplicitAny: loose tool replies for field checks
type Reply = Record<string, any>;

test("MCP tools manage item dependencies, ready queries, project ordering, live workflow, and deprecated project status updates", async () => {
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
  expect(first.workflowState).toBe("ready");
  expect(second.workflowState).toBe("blocked");
  expect(second.blockedBy.map((b: Reply) => b.key)).toEqual([first.key]);

  await call(client, "add_to_project", {
    project: proj.slug,
    items: [second.key, first.key],
  });

  const ordered = (await call(client, "order_project_items", {
    project: proj.slug,
    items: [first.key, second.key],
  })) as Reply;
  expect(ordered.workflow.counts).toEqual({
    done: 0,
    inProgress: 0,
    ready: 1,
    blocked: 1,
    waitingOn: 0,
  });
  expect(
    ordered.workflow.steps.map((s: Reply) => [s.step, s.stage, s.key]),
  ).toEqual([
    [1, 1, first.key],
    [2, 2, second.key],
  ]);

  const readyOnly = (await call(client, "list_items", {
    project: proj.slug,
    ready: true,
  })) as Reply;
  expect(readyOnly.items.map((i: Reply) => i.key)).toEqual([first.key]);

  // Complete first -> second becomes ready
  await call(client, "update_item", { item: first.key, status: "done" });
  const readyAfter = (await call(client, "list_items", {
    project: proj.slug,
    ready: true,
  })) as Reply;
  expect(readyAfter.items.map((i: Reply) => i.key)).toEqual([second.key]);

  const read = (await call(client, "get_project", {
    project: proj.slug,
  })) as Reply;
  expect(read.workflow.counts).toEqual({
    done: 1,
    inProgress: 0,
    ready: 1,
    blocked: 0,
    waitingOn: 0,
  });

  // post_status_update on a project still succeeds and returns deprecated
  const su = (await call(client, "post_status_update", {
    project: proj.slug,
    body: "still works",
    health: "on_track",
  })) as Reply;
  expect(su.body).toBe("still works");
  expect(su.deprecated).toMatch(/deprecated/i);
});
