import { eq } from "drizzle-orm";
import { expect, test, vi } from "vitest";
import { itemInbox } from "../db/schema.js";
import { lastActiveTimes } from "../service/bot-contacts.js";
import { createService } from "../service/index.js";
import type { Actor } from "../service/keys.js";
import { projectKey, setupTestApp } from "../test-app.js";
import { createParkedWorker } from "./worker.js";

const { db, bus, webhooks, pullRequests, published, addBot } = setupTestApp();
const deps = { db, bus, webhooks, pullRequests };
const service = createService(deps);

const HOUR = 3_600_000;
const inAnHour = () => Date.now() + HOUR;

/** One pass of a worker started fresh, as after a restart, with the clock at `at`. */
const passAt = (at: number) =>
  createParkedWorker({ service: createService(deps), now: () => at }).tick();

/** A product with its owner and a worker bot, and a todo of the worker's parked for an hour by `by`. */
function parked(by: "owner" | "worker" = "worker") {
  const product = projectKey();
  const owner = addBot(`owner-${product}`).actor;
  const worker = addBot(`worker-${product}`).actor;
  service.createProduct(owner, { key: product, name: product });
  const add = (title: string, dependsOn?: string[]) =>
    service.addTodo(owner, { product, title, assignee: worker.id, dependsOn });
  const todo = add("Check the price");
  const until = inAnHour();
  const park = {
    parkedUntil: new Date(until).toISOString(),
    parkedReason: "The price check runs then",
  };
  service.updateItem(by === "owner" ? owner : worker, todo.id, park);
  return { owner, worker, product, add, todo, until, park };
}

const entries = (bot: Actor, key: string) =>
  service
    .listUnifiedInbox(bot)
    .items.filter((row) => row.kind === "item" && row.key === key);
const reasons = (bot: Actor, key: string) =>
  entries(bot, key).map((row) => (row.kind === "item" ? row.reason : null));

const item = (actor: Actor, key: string) => service.getItem(actor, key);

test("a parked item comes back when its time comes, with one entry to its assignee, who parked it itself", async () => {
  const { worker, todo, until, park } = parked();
  expect(item(worker, todo.key)).toMatchObject({
    workflowState: "parked",
    parkedReason: park.parkedReason,
    parkedBy: worker.id,
  });
  const wakes: string[] = [];
  const stop = bus.subscribeItems((n) => wakes.push(n.recipientId));
  try {
    await passAt(until - 1);
    expect(item(worker, todo.key).workflowState).toBe("parked");
    expect(wakes).toEqual([]);

    await passAt(until);
    await passAt(until + HOUR);
    expect(item(worker, todo.key)).toMatchObject({
      workflowState: "ready",
      parkedUntil: null,
      parkedReason: null,
      parkedBy: null,
    });
    expect(reasons(worker, todo.key)).toEqual(["due"]);
    expect(wakes).toEqual([worker.id]);
  } finally {
    stop();
  }
});

test("a crash before the write is saved loses nothing and sends nothing twice", async () => {
  const { worker, todo, until } = parked();
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  db.$client.exec(
    "create temp trigger crash before insert on item_inbox when new.reason = 'due' begin select raise(abort, 'crash'); end",
  );
  const wakes: string[] = [];
  const stop = bus.subscribeItems((n) => wakes.push(n.recipientId));
  const publishedBefore = published.length;
  try {
    await passAt(until);
    expect(item(worker, todo.key).workflowState).toBe("parked");
    expect(wakes).toEqual([]);
    expect(published).toHaveLength(publishedBefore);

    db.$client.exec("drop trigger crash");
    await passAt(until);
    expect(item(worker, todo.key).workflowState).toBe("ready");
    expect(wakes).toEqual([worker.id]);
  } finally {
    stop();
    logged.mockRestore();
    db.$client.exec("drop trigger if exists crash");
  }
});

test("one item that can't come back doesn't hold the others", async () => {
  const stuck = parked();
  const other = parked();
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const failing = createParkedWorker({
    service: {
      parksDue: (now) => service.parksDue(now),
      endPark: (id, now) => {
        if (id === stuck.todo.id) throw new Error("locked");
        service.endPark(id, now);
      },
    },
    now: () => other.until,
  });
  try {
    await failing.tick();
  } finally {
    logged.mockRestore();
  }
  expect(item(stuck.worker, stuck.todo.key).workflowState).toBe("parked");
  expect(item(other.worker, other.todo.key).workflowState).toBe("ready");
  await passAt(stuck.until);
});

test("a parked item coming back is recorded once, credited to the bot that parked it", async () => {
  const { owner, todo, until, park } = parked("owner");
  const from = published.length;
  await passAt(until);
  expect(published.slice(from)).toMatchObject([
    {
      actorId: owner.id,
      subjectId: todo.id,
      action: "issue.updated",
      payload: {
        due: true,
        parkedUntil: { from: park.parkedUntil, to: null },
        parkedReason: { from: park.parkedReason, to: null },
      },
    },
  ]);
});

test("an item coming back doesn't make the bot that parked it look active", async () => {
  const { owner, until } = parked("owner");
  const lastActive = () => lastActiveTimes(db, owner.id).get(owner.id);
  const before = lastActive();
  expect(before).toBeInstanceOf(Date);
  vi.useFakeTimers({ toFake: ["Date"], now: until });
  try {
    await passAt(until);
  } finally {
    vi.useRealTimers();
  }
  expect(lastActive()).toEqual(before);
});

test.each([
  ["finished", { status: "done" }],
  ["canceled", { status: "canceled" }],
  ["moved to triage", { type: "issue", status: "triage" }],
  ["turned into a note", { type: "note" }],
] as const)(
  "%s, it is no longer parked and tells nobody, then or when the time comes",
  async (_, patch) => {
    const { owner, worker, todo, until } = parked();
    const before = entries(worker, todo.key);
    service.updateItem(owner, todo.id, patch);
    await passAt(until);
    expect(item(owner, todo.key)).toMatchObject({
      parkedUntil: null,
      parkedReason: null,
      parkedBy: null,
    });
    expect(entries(worker, todo.key)).toEqual(before);
  },
);

test("a new date replaces the old one, so nothing happens at the old time", async () => {
  const { worker, todo, until } = parked();
  service.updateItem(worker, todo.id, {
    parkedUntil: new Date(until + HOUR).toISOString(),
    parkedReason: "Moved an hour",
  });
  await passAt(until);
  expect(item(worker, todo.key).parkedReason).toBe("Moved an hour");
  await passAt(until + HOUR);
  expect(reasons(worker, todo.key)).toEqual(["due"]);
});

test("reassigned while parked, it stays parked and tells the new assignee alone", async () => {
  const { owner, worker, todo, until } = parked();
  const next = addBot("next").actor;
  service.updateItem(owner, todo.id, { assigneeId: next.id });
  const old = entries(worker, todo.key);
  expect(item(owner, todo.key).workflowState).toBe("parked");
  await passAt(until);
  expect(reasons(next, todo.key)).toEqual(["due"]);
  expect(entries(worker, todo.key)).toEqual(old);
});

test("cleared early by another bot, the assignee is told once that it is ready", async () => {
  const { owner, worker, todo, until } = parked();
  service.updateItem(owner, todo.id, { parkedUntil: null });
  expect(item(worker, todo.key)).toMatchObject({
    workflowState: "ready",
    parkedUntil: null,
    parkedReason: null,
    parkedBy: null,
  });
  const told = entries(worker, todo.key);
  expect(told).toMatchObject([{ reason: "ready" }]);
  await passAt(until);
  expect(entries(worker, todo.key)).toEqual(told);
});

test("cleared early by its assignee, it tells nobody", () => {
  const { worker, todo } = parked();
  const before = entries(worker, todo.key);
  service.updateItem(worker, todo.id, { parkedUntil: null });
  expect(entries(worker, todo.key)).toEqual(before);
});

test("cleared early while a prerequisite is unfinished, it isn't called ready", async () => {
  const { owner, worker, add, park, until } = parked();
  const next = add("Then", [add("First").key]);
  service.updateItem(worker, next.id, park);
  service.updateItem(owner, next.id, { parkedUntil: null });
  await passAt(until);
  expect(reasons(worker, next.key)).toEqual(["assigned"]);
});

test("unassigned, its coming back tells the bot that parked it", async () => {
  const { owner, worker, todo, until } = parked();
  // only an issue goes without an assignee
  service.updateItem(owner, todo.id, { type: "issue", assigneeId: null });
  const wakes: string[] = [];
  const stop = bus.subscribeItems((n) => wakes.push(n.recipientId));
  await passAt(until);
  stop();
  expect(item(worker, todo.key).workflowState).toBe("ready");
  expect(reasons(worker, todo.key)).toEqual(["due"]);
  expect(wakes).toEqual([worker.id]);
});

test("a bot that muted the item hears nothing when it comes back", async () => {
  const { worker, todo, until } = parked();
  service.unfollowItem(worker, todo.key);
  await passAt(until);
  expect(reasons(worker, todo.key)).not.toContain("due");
  expect(
    db
      .select()
      .from(itemInbox)
      .where(eq(itemInbox.reason, "due"))
      .all()
      .filter((row) => row.issueId === todo.id),
  ).toEqual([]);
});

test("finishing a prerequisite sends no ready notice while the item is parked", async () => {
  const { owner, worker, add, park, until } = parked();
  const first = add("First");
  const next = add("Then", [first.key]);
  service.updateItem(worker, next.id, park);
  service.updateItem(owner, first.id, { status: "done" });
  expect(reasons(worker, next.key)).toEqual(["assigned"]);
  await passAt(until);
  expect(reasons(worker, next.key)).toEqual(["due"]);
});

test("a wait on a person comes first, and the park still ends under it", async () => {
  const { owner, worker, todo, until } = parked();
  service.updateItem(owner, todo.id, { waitingOn: "Pat", ask: "Which one?" });
  expect(item(worker, todo.key)).toMatchObject({
    workflowState: "waiting_on",
    parkedReason: "The price check runs then",
  });
  // the wait ending leaves it parked, so it isn't ready yet
  const before = entries(worker, todo.key);
  service.updateItem(owner, todo.id, { waitingOn: null });
  expect(item(worker, todo.key).workflowState).toBe("parked");
  expect(entries(worker, todo.key)).toEqual(before);

  service.updateItem(owner, todo.id, { waitingOn: "Pat", ask: "Which one?" });
  await passAt(until);
  expect(item(worker, todo.key)).toMatchObject({
    workflowState: "waiting_on",
    parkedUntil: null,
  });
  expect(reasons(worker, todo.key)).toEqual(["due"]);
});

test("started, it brings back what came due while it was down, then what comes due at each poll, until stopped", async () => {
  // only the clock-driven pieces: the database needs the real event loop
  vi.useFakeTimers({
    toFake: ["setInterval", "clearInterval", "setImmediate", "clearImmediate"],
  });
  const missed = parked();
  const next = parked();
  const last = parked();
  const at = (hours: number) => missed.until + hours * HOUR;
  for (const [hours, { worker, todo, park }] of [
    [1, next],
    [2, last],
  ] as const) {
    const parkedUntil = new Date(at(hours)).toISOString();
    service.updateItem(worker, todo.id, { ...park, parkedUntil });
  }
  const states = () =>
    [missed, next, last].map(
      ({ worker, todo }) => item(worker, todo.key).workflowState,
    );
  let now = at(0);
  const running = createParkedWorker({
    service,
    now: () => now,
    pollMs: 5_000,
  });
  try {
    running.start();
    // a tick past the pass's start, and later past each poll, so the pass ends
    await vi.advanceTimersByTimeAsync(1);
    expect(states()).toEqual(["ready", "parked", "parked"]);

    now = at(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(states()).toEqual(["ready", "ready", "parked"]);

    await running.stop();
    now = at(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(states()).toEqual(["ready", "ready", "parked"]);
  } finally {
    await running.stop();
    vi.useRealTimers();
  }
});
