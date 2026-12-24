import { expect, test } from "vitest";
import { projectKey, setupTestApp } from "../test-app.js";
import { buildEnvelope } from "./payload.js";

const { db, request, published } = setupTestApp();

// biome-ignore lint/suspicious/noExplicitAny: loose response bodies for field reads
type Body = Record<string, any>;

const PUBLIC = "https://trail.example";

async function api(method: string, path: string, json?: unknown) {
  const res = await request(method, `/api/v1${path}`, { json });
  expect(res.status, JSON.stringify(await res.clone().json())).toBeLessThan(
    300,
  );
  return (await res.json()) as Body;
}

/** The webhook data of each event the writes in `act` publish. */
async function envelopesOf(act: () => Promise<unknown>) {
  const since = published.length;
  await act();
  return published
    .slice(since)
    .map((event) => buildEnvelope(db, event, PUBLIC).data as Body);
}

test("an item's webhook carries whom it waits on, the ask, its choices and since when, on the set, on the clear, and beside a payload cut short", async () => {
  const key = (
    await api("POST", "/products", { key: projectKey(), name: "hooks" })
  ).key;
  const todo = await api("POST", "/items", {
    type: "todo",
    product: key,
    title: "pick a region",
  });

  const [set] = await envelopesOf(() =>
    api("PATCH", `/items/${todo.key}`, {
      waiting_on: "Justin",
      ask: "Pick a region",
      choices: ["Frankfurt", "Virginia"],
      // a change this long cuts the payload to its first 2000 characters
      description: "d".repeat(3000),
    }),
  );
  const since = (await api("GET", `/items/${todo.key}`)).waitingSince;
  expect(set?.payload.truncated).toBe(true);
  expect(set?.subject).toMatchObject({
    key: todo.key,
    waitingOn: "Justin",
    ask: "Pick a region",
    waitingSince: since,
    choices: ["Frankfurt", "Virginia"],
  });

  const [comment] = await envelopesOf(() =>
    api("POST", `/items/${todo.key}/comments`, { body: "asked" }),
  );
  expect(comment?.subject).toMatchObject({
    type: "comment",
    key: todo.key,
    waitingOn: "Justin",
  });

  const [clear] = await envelopesOf(() =>
    api("PATCH", `/items/${todo.key}`, { waiting_on: null }),
  );
  expect(clear?.subject).toMatchObject({
    waitingOn: null,
    ask: null,
    waitingSince: null,
    choices: null,
  });
  expect(clear?.payload).toEqual({
    waitingOn: { from: "Justin", to: null },
    ask: { from: "Pick a region", to: null },
    waitingSince: { from: since, to: null },
    choices: { from: ["Frankfurt", "Virginia"], to: null },
  });
});
