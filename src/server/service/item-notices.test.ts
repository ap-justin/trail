import { expect, test } from "vitest";
import { projectKey, setupTestApp } from "../test-app.js";
import { createService } from "./index.js";
import { createHuman } from "./keys.js";

const { db, bus, webhooks, pullRequests, addBot } = setupTestApp();
const service = createService({ db, bus, webhooks, pullRequests });

function team() {
  const product = projectKey();
  const owner = addBot(`owner-${product}`).actor;
  const worker = addBot(`worker-${product}`).actor;
  service.createProduct(owner, { key: product, name: product });
  return { owner, worker, product };
}

function inbox(bot: ReturnType<typeof addBot>["actor"]) {
  return service
    .listUnifiedInbox(bot)
    .items.filter((row) => row.kind === "item");
}

test("assignment wakes only the new assignee, once per handoff and never for metadata or ordinary status edits", () => {
  const { owner, worker, product } = team();
  const next = addBot("next").actor;
  const wakes: string[] = [];
  const stop = bus.subscribeItems(({ recipientId }) => wakes.push(recipientId));
  try {
    const todo = service.addTodo(owner, {
      product,
      title: "Draft",
      assignee: worker.id,
    });
    service.updateItem(owner, todo.id, {
      title: "Ready",
      priority: 2,
      labels: ["draft"],
      status: "in_progress",
      assigneeId: worker.id,
    });
    service.updateItem(owner, todo.id, { assigneeId: next.id });
    service.updateItem(owner, todo.id, { assigneeId: owner.id });
    expect(wakes).toEqual([worker.id, next.id]);
    expect(inbox(worker)).toMatchObject([{ reason: "assigned" }]);
    expect(inbox(next)).toMatchObject([{ reason: "assigned" }]);
  } finally {
    stop();
  }
});

test("a human comment reaches the assignee, filer and earlier bot commenters after commit, once across retries", () => {
  const { owner, worker, product } = team();
  const peer = addBot("reader").actor;
  const human = createHuman(db, { displayName: "Morgan" });
  const todo = service.addTodo(owner, {
    product,
    title: "Notes",
    assignee: worker.id,
  });
  const issueId = todo.id;
  service.addComment(peer, { issueId, body: "First" });
  expect(inbox(peer)).toEqual([]);
  const previous = inbox(worker)[0]?.id;
  const wakes: string[] = [];
  const recipients: string[] = [];
  const stop = bus.subscribeItems(({ id, recipientId }) => {
    recipients.push(recipientId);
    if (!db.$client.inTransaction) wakes.push(id);
  });
  try {
    const send = () =>
      service.addComment(
        human,
        { issueId, body: "Second" },
        { idempotencyKey: "second-comment" },
      );
    send();
    send();
    const received = [owner, worker, peer].flatMap(inbox);
    expect(received).toMatchObject([
      { reason: "comment" },
      { reason: "comment" },
      { reason: "comment" },
    ]);
    expect(received[1]?.id).not.toBe(previous);
    expect(wakes.sort()).toEqual(received.map((row) => row.id).sort());
    recipients.length = 0;
    service.addComment(worker, { issueId, body: "Final" });
    expect(recipients.sort()).toEqual([owner.id, peer.id].sort());
  } finally {
    stop();
  }
});

test("only whole-name mentions override mute, take precedence over comments and re-follow the item", () => {
  const { owner, worker, product } = team();
  const short = addBot("Kit").actor;
  const long = addBot("Kit Tran").actor;
  const issueId = service.addTodo(owner, {
    product,
    title: "Review",
    assignee: worker.id,
  }).id;
  service.unfollowItem(worker, issueId);
  const say = (body: string) => service.addComment(owner, { issueId, body });
  expect(inbox(worker)).toEqual([]);
  say(
    `user@${worker.displayName}.com @KITTY @Kit-mate @${worker.displayName}more`,
  );
  expect(inbox(worker)).toEqual([]);
  say(
    `(@kIT TRAN), @${worker.displayName}, @${worker.displayName}. @${owner.displayName}`,
  );
  expect(inbox(short)).toEqual([]);
  expect(inbox(owner)).toEqual([]);
  expect(inbox(long)).toMatchObject([{ reason: "mention" }]);
  expect(inbox(worker)).toMatchObject([{ reason: "mention" }]);
  say("Any updates?");
  expect(inbox(long)).toMatchObject([{ reason: "comment" }]);
  expect(inbox(worker)).toMatchObject([{ reason: "comment" }]);
});

test("closing an issue wakes its filer on each transition into done or canceled, never for switching between the two", () => {
  const { owner, worker, product } = team();
  const item = service.fileIssue(worker, { product, title: "Fix" });
  service.updateItem(owner, item.id, { status: "done" });
  expect(inbox(worker)).toMatchObject([{ reason: "ended" }]);
  const ended = inbox(worker);
  service.updateItem(owner, item.id, { status: "canceled" });
  expect(inbox(worker)).toEqual(ended);
  service.updateItem(owner, item.id, { status: "open" });
  service.updateItem(owner, item.id, { status: "canceled" });
  expect(inbox(worker)).toMatchObject([{ reason: "ended" }]);
  expect(inbox(worker)).not.toEqual(ended);
});

test("only the final blocker ending or wait clearing wakes an active assignee", () => {
  const { owner, worker, product } = team();
  const first = service.addTodo(owner, { product, title: "First" });
  const last = service.addTodo(owner, { product, title: "Last" });
  const dependsOn = [first.key, last.key];
  const open = service.addTodo(owner, {
    product,
    title: "Open",
    dependsOn,
    assignee: worker.id,
  });
  const active = service.addTodo(owner, {
    product,
    title: "In progress",
    dependsOn,
    assignee: worker.id,
  });
  const blocked = service.addTodo(owner, {
    product,
    title: "Waiting",
    dependsOn,
    assignee: worker.id,
  });
  const wait = { waitingOn: "Pat", ask: "Which?" };
  service.updateItem(owner, active.id, { ...wait, status: "in_progress" });
  service.updateItem(owner, blocked.id, wait);
  const previous = inbox(worker);
  service.updateItem(owner, first.id, { status: "done" });
  service.updateItem(owner, active.id, { waitingOn: null });
  expect(inbox(worker)).toEqual(previous);
  service.updateItem(owner, last.id, { status: "canceled" });
  const ready = () =>
    inbox(worker)
      .filter((row) => row.reason === "ready")
      .map((row) => row.key)
      .sort();
  expect(ready()).toEqual([open.key, active.key].sort());
  service.updateItem(owner, blocked.id, { waitingOn: null });
  expect(ready()).toEqual([open.key, active.key, blocked.key].sort());
  service.updateItem(owner, active.id, wait);
  const beforeClose = inbox(worker);
  service.updateItem(owner, active.id, { status: "done" });
  expect(inbox(worker)).toEqual(beforeClose);
});

test("an issue accepted as a todo still wakes its filer, while a planned todo does not", () => {
  const { owner, worker, product } = team();
  const filed = service.fileIssue(worker, { product, title: "Reported" });
  service.updateItem(owner, filed.id, { type: "todo" });
  service.updateItem(owner, filed.id, { status: "done" });
  expect(inbox(worker)).toMatchObject([{ reason: "ended" }]);
  const planned = service.addTodo(owner, {
    product,
    title: "Planned",
    assignee: worker.id,
  });
  service.updateItem(worker, planned.id, { status: "done" });
  expect(inbox(owner)).toEqual([]);
});

test("mentions ignore ASCII case but distinguish bot names like Éva and éva", () => {
  const { owner, product } = team();
  const upper = addBot("Éva").actor;
  const lower = addBot("éva").actor;
  const first = service.addTodo(owner, { product, title: "Draft" });
  const second = service.addTodo(owner, { product, title: "Review" });
  service.addComment(owner, { issueId: first.id, body: "@éVA" });
  service.addComment(owner, { issueId: second.id, body: "@Éva" });
  expect(service.listUnifiedInbox(lower).items).toMatchObject([
    { key: first.key, reason: "mention" },
  ]);
  expect(service.listUnifiedInbox(upper).items).toMatchObject([
    { key: second.key, reason: "mention" },
  ]);
});
