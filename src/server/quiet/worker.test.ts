import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createService } from "../service/index.js";
import { type Actor, createHuman } from "../service/keys.js";
import { projectKey, setupTestApp } from "../test-app.js";
import { createQuietWorker } from "./worker.js";

const { db, bus, webhooks, pullRequests, published, addBot } = setupTestApp();
const deps = { db, bus, webhooks, pullRequests };
const service = createService(deps);

const DAY = 86_400_000;
const START = Date.UTC(2027, 0, 1);

/** Every item notice sent in the test, by recipient. */
let wakes: string[] = [];
let stopListening = () => {};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  // a pass takes whatever is quiet, so nothing is left of the test before
  db.$client.exec(
    "delete from item_inbox; update issue set status = 'open', completed_at = null",
  );
  wakes = [];
  stopListening = bus.subscribeItems((n) => wakes.push(n.recipientId));
});
afterEach(() => {
  stopListening();
  vi.useRealTimers();
});

/** Sets the clock this many days after the test's start. */
const day = (days: number) => vi.setSystemTime(START + days * DAY);

/** One pass of a worker started fresh, as after a restart. */
const pass = () => createQuietWorker({ service: createService(deps) }).tick();

/** The bots a pass at this day notifies. */
function toldOn(days: number) {
  day(days);
  wakes = [];
  pass();
  return wakes;
}

/** A product with its owner and a worker bot; `start` adds a todo the worker has in progress. */
function team() {
  const product = projectKey();
  const owner = addBot(`owner-${product}`).actor;
  const worker = addBot(`worker-${product}`).actor;
  service.createProduct(owner, { key: product, name: product });
  const start = (title: string, dependsOn?: string[]) => {
    const todo = service.addTodo(owner, {
      product,
      title,
      assignee: worker.id,
      dependsOn,
    });
    service.updateItem(worker, todo.id, { status: "in_progress" });
    wakes = [];
    return todo;
  };
  return { product, owner, worker, start };
}

const notices = (bot: Actor) =>
  service
    .listUnifiedInbox(bot)
    .items.flatMap((row) =>
      row.kind === "item"
        ? [{ id: row.id, key: row.key, reason: row.reason }]
        : [],
    );

test("work in progress with no activity for a week reaches its bot once, and again a week after that", () => {
  const { worker, start } = team();
  const todo = start("Draft");
  const events = published.length;

  expect(toldOn(6.99)).toEqual([]);
  expect(toldOn(7)).toEqual([worker.id]);
  expect(notices(worker)).toMatchObject([{ key: todo.key, reason: "quiet" }]);
  expect(toldOn(7.01)).toEqual([]);

  // reading the notice is no activity: it neither stops the next one nor moves it
  day(9);
  service.markRead(
    worker,
    [],
    notices(worker).map((n) => n.id),
  );
  expect(toldOn(13.99)).toEqual([]);
  expect(toldOn(14)).toEqual([worker.id]);
  expect(notices(worker)).toMatchObject([{ key: todo.key, reason: "quiet" }]);

  // the feed, webhooks and the item itself carry nothing of it
  expect(published).toHaveLength(events);
  expect(service.getItem(worker, todo.key).updatedAt).toEqual(new Date(START));
});

test("a notice that came due while the server was down goes out once when it is back, and again a week after it if left unread", () => {
  const { worker, start } = team();
  start("Draft");
  expect(toldOn(30)).toEqual([worker.id]);
  expect(toldOn(30)).toEqual([]);
  expect(toldOn(36.99)).toEqual([]);
  expect(toldOn(37)).toEqual([worker.id]);
});

test.each([
  [
    "a change",
    (by: Actor, id: string) =>
      service.updateItem(by, id, { title: `Draft, day ${Date.now()}` }),
  ],
  [
    "a comment",
    (by: Actor, issueId: string) =>
      service.addComment(by, { issueId, body: "Half done" }),
  ],
])("%s starts the week again", (_, act) => {
  const { worker, start } = team();
  const todo = start("Draft");
  day(6);
  act(worker, todo.id);
  expect(toldOn(12.99)).toEqual([]);
  expect(toldOn(13)).toEqual([worker.id]);

  day(15);
  act(worker, todo.id);
  expect(toldOn(21.99)).toEqual([]);
});

test("work that is parked, waiting on a person or blocked sends nothing until a week after nothing holds it", () => {
  const { owner, worker, start } = team();
  const first = start("First");
  service.updateItem(owner, first.id, { status: "open" });
  start("Then", [first.key]);
  const parked = start("Parked");
  service.updateItem(worker, parked.id, {
    parkedUntil: new Date(START + 60 * DAY).toISOString(),
    parkedReason: "The price check runs then",
  });
  const waiting = start("Waiting");
  service.updateItem(worker, waiting.id, { waitingOn: "Pat", ask: "Which?" });
  expect(toldOn(20)).toEqual([]);

  // its own bot ends each hold, which sends that bot no notice of its own
  service.updateItem(worker, first.id, { status: "done" });
  service.updateItem(worker, parked.id, { parkedUntil: null });
  service.updateItem(worker, waiting.id, { waitingOn: null });
  expect(toldOn(26.99)).toEqual([]);
  expect(toldOn(27)).toEqual([worker.id, worker.id, worker.id]);
});

test("a prerequisite ending restarts only the items that waited on it", () => {
  const { product, owner, worker, start } = team();
  start("Draft");
  day(6);
  const first = service.addTodo(owner, { product, title: "First" });
  service.addTodo(owner, { product, title: "Then", dependsOn: [first.key] });
  service.updateItem(owner, first.id, { status: "done" });
  expect(toldOn(7)).toEqual([worker.id]);
});

test("work nobody started, finished work and a person's own work send nothing", () => {
  const { owner, worker, start } = team();
  service.updateItem(worker, start("Not started").id, { status: "open" });
  service.updateItem(worker, start("Finished").id, { status: "done" });
  const person = createHuman(db, { displayName: "Robin" });
  service.updateItem(owner, start("Theirs").id, { assigneeId: person.id });
  expect(toldOn(8)).toEqual([]);
});

test("a bot that muted its quiet item hears nothing of it, and holds up no other bot", () => {
  const muted = team();
  service.unfollowItem(muted.worker, muted.start("Muted").key);
  day(1);
  const other = team();
  other.start("Other");
  expect(toldOn(8)).toEqual([other.worker.id]);
  expect(notices(muted.worker)).toEqual([]);
});

test("a bot mentioned on its own item is still told when it goes quiet", () => {
  const { owner, worker, start } = team();
  const todo = start("Draft");
  service.addComment(owner, {
    issueId: todo.id,
    body: `@${worker.displayName} still on this?`,
  });
  // the mention landed, which sets `following` on the bot's entry
  expect(notices(worker)).toMatchObject([{ key: todo.key, reason: "mention" }]);
  expect(toldOn(7)).toEqual([worker.id]);
});

test("a backlog wakes one bot a pass, the longest quiet first, for all its items at once", () => {
  const one = team();
  const two = team();
  const three = team();
  const items = [one.start("First"), one.start("Second")];
  day(1);
  two.start("Added later, quiet longest");
  day(2);
  for (const { id } of items) {
    service.updateItem(one.worker, id, { priority: 2 });
  }
  day(3);
  two.start("Fresher than the other bot's");
  day(4);
  three.start("Freshest");
  expect(toldOn(20)).toEqual([two.worker.id, two.worker.id]);
  expect(toldOn(20.01)).toEqual([one.worker.id, one.worker.id]);
  expect(toldOn(20.02)).toEqual([three.worker.id]);
  expect(toldOn(20.03)).toEqual([]);
});

test("a pass that can't save tells nobody, and the next one does", () => {
  const { worker, start } = team();
  start("First");
  start("Second");
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  db.$client.exec(
    "create temp trigger crash before insert on item_inbox when (select count(*) from item_inbox where reason = 'quiet') = 1 begin select raise(abort, 'crash'); end",
  );
  try {
    expect(toldOn(7)).toEqual([]);
    expect(logged).toHaveBeenCalledOnce();
  } finally {
    db.$client.exec("drop trigger crash");
    logged.mockRestore();
  }
  expect(notices(worker).map((n) => n.reason)).not.toContain("quiet");
  expect(toldOn(7)).toEqual([worker.id, worker.id]);
});

test("started, it passes at once and then every ten minutes, until stopped", () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  const one = team();
  const two = team();
  const three = team();
  for (const { start } of [one, two, three]) start("Draft");
  day(8);
  const running = createQuietWorker({ service });
  running.start();
  expect(wakes).toHaveLength(1);
  vi.advanceTimersByTime(10 * 60_000 - 1);
  expect(wakes).toHaveLength(1);
  vi.advanceTimersByTime(1);
  expect(wakes).toHaveLength(2);
  running.stop();
  vi.advanceTimersByTime(60 * 60_000);
  expect(wakes).toHaveLength(2);
});
