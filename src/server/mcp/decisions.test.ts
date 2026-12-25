import { expect, test } from "vitest";
import { atFakeTimeAsync, projectKey, setupTestApp } from "../test-app.js";
import { mcpClients } from "./test-client.js";

const { app, bot, request } = setupTestApp();
const { connect, call, callError } = mcpClients(app);

test("record_decision saves an answer from a comment, and get_item, list_items and search show it over MCP and REST", async () => {
  const client = await connect(bot.key);
  const product = projectKey();
  await call(client, "create_product", { key: product, name: "decisions" });
  const asked = await call(client, "add_todo", { product, title: "Region" });
  const answer = await call(client, "add_comment", {
    item: asked.key,
    body: "Oslo",
  });
  // listed newest first, so it must not share the decision's millisecond
  const [old] = await atFakeTimeAsync([
    () => call(client, "add_note", { product, title: "Paris first" }),
  ]);
  const made = await call(client, "record_decision", {
    decision: "Host in Oslo",
    reason: "Closest to the readers.",
    comment: answer.id,
    replaces: [old?.key],
  });
  const decision = {
    decidedBy: expect.any(String),
    decidedAt: answer.createdAt,
    source: { item: asked.key, commentId: answer.id },
    replaces: [
      { key: old?.key, title: "Paris first", type: "note", status: "archived" },
    ],
  };
  expect(made).toMatchObject({ product, decision });
  const rest = async (path: string) =>
    (await (await request("GET", `/api/v1${path}`)).json()) as {
      items?: unknown[];
    };
  for (const item of [
    await call(client, "get_item", { item: made.key }),
    await rest(`/items/${made.key}`),
    (await call(client, "search", { query: "Oslo host", product })).items[0],
    (await rest(`/search?query=paris&product=${product}`)).items?.[0],
  ]) {
    expect(item).toMatchObject({ key: made.key, decision });
  }
  const { items } = await call(client, "list_items", { product, type: "note" });
  expect(items).toMatchObject([
    { key: made.key, decidedAt: answer.createdAt },
    { key: old?.key, status: "archived", replacedBy: made.key },
  ]);
});

test("a decision sent without a reason is refused with what to send", async () => {
  const client = await connect(bot.key);
  const product = projectKey();
  await call(client, "create_product", { key: product, name: "refusals" });
  expect(
    await callError(client, "record_decision", {
      product,
      decision: "Do",
      decided_by: "Sam",
    }),
  ).toMatch(/say why this was decided/);
});

test("who, when and the idempotency key arrive over MCP and REST", async () => {
  const client = await connect(bot.key);
  const product = projectKey();
  await call(client, "create_product", { key: product, name: "sent" });
  const when = "2026-03-01T09:00:00.000Z";
  const body = (decision: string) => ({
    product,
    decision,
    reason: "r",
    decided_by: "Sam",
    decided_at: when,
  });
  const tool = () =>
    call(client, "record_decision", {
      ...body("Lamps"),
      idempotency_key: "mcp-1",
    });
  const rest = async () =>
    (await (
      await request("POST", "/api/v1/decisions", {
        json: body("Walls"),
        headers: { "Idempotency-Key": "rest-1" },
      })
    ).json()) as { key: string };
  for (const send of [tool, rest]) {
    const saved = await send();
    expect(saved).toMatchObject({
      decision: { decidedBy: "Sam", decidedAt: when },
    });
    expect((await send()).key).toBe(saved.key);
  }
});
