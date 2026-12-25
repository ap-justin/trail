import { expect, test } from "vitest";
import { projectKey, setupTestApp } from "../test-app.js";
import { mcpClients } from "./test-client.js";

const { app, bot, request } = setupTestApp();
const { connect, call } = mcpClients(app);

test("get_overview and GET /products/{key}/overview give the same overview", async () => {
  const client = await connect(bot.key);
  const product = projectKey();
  await call(client, "create_product", {
    key: product,
    name: "Ferries",
    description: "Boats on time.",
  });
  const made = await call(client, "record_decision", {
    product,
    decision: "Fares are flat",
    reason: "Agreed.",
    decided_by: "Sam",
  });
  const overview = await call(client, "get_overview", { product });
  expect(overview).toMatchObject({
    product: { key: product, name: "Ferries", description: "Boats on time." },
    decisions: [{ key: made.key }],
  });
  const res = await request("GET", `/api/v1/products/${product}/overview`);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual(overview);
});
