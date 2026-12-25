import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, expect, test, vi } from "vitest";
import { migrate, openDatabase } from "../db/client.js";
import { createEventBus } from "../events/bus.js";
import { testPullRequests, testWebhooks } from "../test-app.js";
import { createService } from "./index.js";
import { authenticateKey, createBot, type KeyScopeInput } from "./keys.js";
import { OVERVIEW_MAX } from "./validate.js";

const dir = mkdtempSync(join(tmpdir(), "trail-overview-"));
const db = openDatabase(join(dir, "trail.db"));
migrate(db);
afterAll(() => {
  db.$client.close();
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  vi.useRealTimers();
});

const service = createService({
  db,
  bus: createEventBus(),
  webhooks: testWebhooks,
  pullRequests: testPullRequests(db),
});
const admin = createBot(db, "admin").actor;

function keyed(name: string, scope: KeyScopeInput) {
  const actor = authenticateKey(db, createBot(db, name, { scope }).key);
  if (!actor) throw new Error("minted key did not authenticate");
  return actor;
}

let products = 0;
function newProduct() {
  const key = `B${String(++products).padStart(2, "0")}`;
  service.createProduct(admin, { key, name: `Product ${key}` });
  return key;
}
const todo = (product: string, title: string) =>
  service.addTodo(admin, { product, title }).key;
const note = (product: string, title: string) =>
  service.addNote(admin, { product, title }).key;
const decide = (product: string, decision: string, more = {}) =>
  service.recordDecision(admin, {
    product,
    decision,
    reason: "because",
    decidedBy: "Sam",
    separate: true,
    ...more,
  }).key;
const day = (n: number) => `2026-03-${String(n).padStart(2, "0")}T00:00:00Z`;

test("an overview gives the decisions in force, what waits on a person, what is under way, what finished lately and the other notes", () => {
  const product = newProduct();
  vi.useFakeTimers({
    now: new Date("2026-02-24T00:00:00Z"),
    toFake: ["Date"],
  });
  // 15 days before the overview
  const longAgo = todo(product, "Finished long ago");
  service.updateItem(admin, longAgo, { status: "done" });
  // 13 days before it; the one made first ends last
  vi.setSystemTime(new Date("2026-02-26T00:00:00Z"));
  const dropped = todo(product, "Add a live feed");
  const done = todo(product, "Add a login page");
  service.updateItem(admin, done, {
    status: "done",
    result: "People sign in.",
  });
  vi.setSystemTime(new Date(day(10)));
  const first = decide(product, "Lists are paged", { decidedAt: day(5) });
  const old = decide(product, "Files live on disk", { decidedAt: day(3) });
  const inForce = decide(product, "Files live in a bucket", {
    decidedAt: day(4),
    replaces: [old],
  });
  const plain = note(product, "How the importer works");
  const newer = note(product, "Where the logs go");
  const archived = note(product, "An old record");
  service.updateItem(admin, archived, { status: "archived" });
  const later = todo(product, "Pick a colour");
  const waiting = todo(product, "Pick a region");
  service.updateItem(admin, waiting, {
    status: "in_progress",
    waitingOn: "Kim",
    ask: "Choose the region",
  });
  const touched = todo(product, "Review the exporter");
  service.updateItem(admin, touched, { status: "in_progress" });
  const underWay = todo(product, "Write the exporter");
  service.updateItem(admin, underWay, { status: "in_progress" });
  const parked = todo(product, "Wait for the new API");
  service.updateItem(admin, parked, {
    status: "in_progress",
    parkedUntil: day(20),
    parkedReason: "It opens that day",
  });
  todo(product, "Not started");
  vi.setSystemTime(new Date(day(11)));
  service.updateItem(admin, dropped, { status: "canceled" });
  service.updateItem(admin, later, { waitingOn: "Lee", ask: "Which blue?" });
  service.updateItem(admin, touched, { priority: 1 });
  service.updateItem(admin, plain, { description: "It reads CSV." });
  note(newProduct(), "Elsewhere");

  const { next, ...overview } = service.getOverview(
    admin,
    product.toLowerCase(),
  );
  expect(next).toMatch(/^search /);
  expect(overview).toEqual({
    product: { key: product, name: `Product ${product}` },
    decisions: [
      expect.objectContaining({ key: first }),
      {
        key: inForce,
        title: "Files live in a bucket",
        reason: "because",
        decidedBy: "Sam",
        decidedAt: "2026-03-04T00:00:00.000Z",
      },
    ],
    waitingOnPeople: [
      {
        key: waiting,
        title: "Pick a region",
        waitingOn: "Kim",
        ask: "Choose the region",
      },
      expect.objectContaining({ key: later }),
    ],
    inProgress: [
      expect.objectContaining({ key: touched }),
      { key: underWay, title: "Write the exporter", assignee: "admin" },
    ],
    finished: [
      {
        key: dropped,
        title: "Add a live feed",
        status: "canceled",
        result: null,
        completedAt: "2026-03-11T00:00:00.000Z",
      },
      expect.objectContaining({
        key: done,
        status: "done",
        result: "People sign in.",
      }),
    ],
    notes: [
      { key: plain, title: "How the importer works" },
      { key: newer, title: "Where the logs go" },
    ],
    leftOut: {
      decisions: 0,
      waitingOnPeople: 0,
      inProgress: 0,
      finished: 0,
      notes: 0,
    },
  });
});

test("a crowded product's overview stays within its size, counts what it leaves out and gives decisions most room", () => {
  const product = newProduct();
  service.updateProduct(admin, product, { description: "word ".repeat(2000) });
  // quotes, line ends and characters outside the basic plane take more room as JSON than they count
  const long = `"\n🦊`.repeat(1000);
  const made = Array.from({ length: 160 }, (_, i) =>
    decide(product, `Decision ${i} ${"x".repeat(150)}`, {
      reason: long,
      decidedAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
    }),
  );
  for (let i = 0; i < 40; i++) {
    note(product, `Note ${i} ${"y".repeat(250)}`);
    const work = todo(product, `Work ${i}`);
    service.updateItem(admin, work, { status: "in_progress" });
  }
  const overview = service.getOverview(admin, product);
  const size = JSON.stringify(overview).length;
  expect(size).toBeLessThanOrEqual(OVERVIEW_MAX);
  // nearly full: no more than the longest row is left over
  expect(size).toBeGreaterThan(OVERVIEW_MAX - 1200);
  expect(overview.decisions.map((d) => d.key)).toEqual(
    made.reverse().slice(0, overview.decisions.length),
  );
  expect(overview.decisions.length).toBeGreaterThan(2 * overview.notes.length);
  for (const [section, all] of [
    ["decisions", 160],
    ["inProgress", 40],
    ["notes", 40],
  ] as const) {
    expect(overview[section].length, section).toBeGreaterThan(1);
    expect(overview[section].length + overview.leftOut[section], section).toBe(
      all,
    );
  }
});

test.each([
  ["to a project", (slug: string) => ({ projects: [slug] })],
  [
    "to another product, through a project",
    (_: string, drawing: string) => ({ products: [drawing] }),
  ],
])("a key limited %s gets and counts only what it can open", (name, scope) => {
  const product = newProduct();
  const drawing = newProduct();
  service.updateProduct(admin, product, { description: "Hidden words" });
  const slug = `overview-${product.toLowerCase()}`;
  service.createProject(admin, {
    name: slug,
    slug,
    products: [product, drawing],
  });
  const seen = decide(product, "Seen");
  service.addToProject(admin, slug, [seen]);
  decide(product, "Unseen");
  note(product, "Unseen note");
  for (const status of ["in_progress", "done"] as const) {
    service.updateItem(admin, todo(product, "Unseen work"), { status });
  }
  service.updateItem(admin, todo(product, "Unseen wait"), {
    waitingOn: "Kim",
    ask: "Say when",
  });
  const actor = keyed(`overview ${name}`, scope(slug, drawing));
  const { next: _, ...overview } = service.getOverview(actor, product);
  expect(overview).toEqual({
    product: { key: product, name: `Product ${product}` },
    decisions: [expect.objectContaining({ key: seen })],
    waitingOnPeople: [],
    inProgress: [],
    finished: [],
    notes: [],
    leftOut: {
      decisions: 0,
      waitingOnPeople: 0,
      inProgress: 0,
      finished: 0,
      notes: 0,
    },
  });
  // and a key that lists the product reads all of it
  const whole = keyed(`whole ${name}`, { products: [product] });
  expect(service.getOverview(whole, product)).toEqual(
    service.getOverview(admin, product),
  );
});
