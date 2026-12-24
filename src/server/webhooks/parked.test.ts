import { eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { webhookDelivery } from "../db/schema.js";
import { createParkedWorker } from "../parked/worker.js";
import { createService } from "../service/index.js";
import { projectKey, setupTestApp, testWebhookSettings } from "../test-app.js";
import { buildEnvelope } from "./payload.js";
import { createWebhookWorker } from "./worker.js";

const { bot, db, bus, webhooks, pullRequests, request, published } =
  setupTestApp();
const service = createService({ db, bus, webhooks, pullRequests });

// biome-ignore lint/suspicious/noExplicitAny: loose response bodies for field reads
type Body = Record<string, any>;

const PUBLIC = "https://trail.example";
const HOUR = 3_600_000;

async function api(method: string, path: string, json?: unknown) {
  const res = await request(method, `/api/v1${path}`, { json });
  expect(res.status, await res.clone().text()).toBeLessThan(300);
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

test("webhooks carry the date as an item is parked and as it comes back, and the bot that parked it is sent only the second", async () => {
  const product = await api("POST", "/products", {
    key: projectKey(),
    name: "hooks",
  });
  const todo = await api("POST", "/items", {
    type: "todo",
    product: product.key,
    title: "check the price",
  });
  const hook = await service.createWebhook(bot.actor, {
    url: "https://example.com/hook",
    secret: "whsec_parked_0123456789abcdef",
    products: [product.key],
  });
  const queued = () =>
    db
      .select({ type: webhookDelivery.type })
      .from(webhookDelivery)
      .where(eq(webhookDelivery.subscriptionId, hook.id))
      .all()
      .map(({ type }) => type);

  const until = Date.now() + HOUR;
  const parkedUntil = new Date(until).toISOString();
  const parkedReason = "The price check runs then";
  const [set] = await envelopesOf(() =>
    api("PATCH", `/items/${todo.key}`, {
      parked_until: parkedUntil,
      parked_reason: parkedReason,
    }),
  );
  expect(set?.subject).toMatchObject({ parkedUntil, parkedReason });
  expect(queued()).toEqual([]);

  const back = await envelopesOf(() =>
    createParkedWorker({ service, now: () => until }).tick(),
  );
  expect(back).toHaveLength(1);
  expect(back[0]?.subject).toMatchObject({
    parkedUntil: null,
    parkedReason: null,
  });
  expect(back[0]?.payload).toEqual({
    parkedUntil: { from: parkedUntil, to: null },
    parkedReason: { from: parkedReason, to: null },
    due: true,
  });

  // turning own events off, which drops the queued ones, leaves this one to go out
  await service.updateWebhook(bot.actor, hook.id, { includeOwnEvents: false });
  const sent: Body[] = [];
  await createWebhookWorker({
    db,
    bus,
    settings: testWebhookSettings({
      transport: async ({ body }) => {
        sent.push(JSON.parse(body));
        return { status: 204 };
      },
    }),
  }).tick();
  expect(sent).toContainEqual(
    expect.objectContaining({
      type: "trail.item.updated",
      data: expect.objectContaining({ payload: back[0]?.payload }),
    }),
  );
});
