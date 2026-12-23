import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, expect, test } from "vitest";
import { setupTestApp } from "../test-app.js";

const { app, addBot } = setupTestApp();

// biome-ignore lint/suspicious/noExplicitAny: loose tool results for field reads
type Body = Record<string, any>;

const endpoint = new URL("http://trail.test/mcp");
const clients: Client[] = [];
afterAll(async () => {
  await Promise.all(clients.map((c) => c.close()));
});

async function connect(key: string) {
  const client = new Client({ name: "trail-test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { authorization: `Bearer ${key}` } },
      fetch: async (url, init) => app.request(String(url), init),
    }),
  );
  clients.push(client);
  return client;
}

async function call(client: Client, name: string, args: Body = {}) {
  const result = await client.callTool({ name, arguments: args });
  const [first] = result.content as { type: string; text: string }[];
  expect(result.isError, first?.text).toBeFalsy();
  return JSON.parse(first?.text ?? "null") as Body;
}

test("a bot names its doorbell, then clears it, and whoami follows", async () => {
  const bell = addBot("mcp-bell");
  const ref = { id: bell.actor.id, name: "mcp-bell" };
  const mine = await connect(addBot("mcp-ringer").key);
  expect(await call(mine, "set_my_doorbell", { bot: "mcp-bell" })).toEqual({
    doorbell: ref,
  });
  expect((await call(mine, "whoami")).doorbell).toEqual(ref);
  expect(await call(mine, "clear_my_doorbell")).toEqual({ doorbell: null });
  expect((await call(mine, "whoami")).doorbell).toBeNull();
});
