import { expect, test } from "vitest";
import { atFakeTime, projectKey, setupTestApp } from "../test-app.js";
import { ForbiddenActionError, NotFoundError } from "./errors.js";
import { createService } from "./index.js";
import {
  authenticateKey,
  createKey,
  type KeyScopeInput,
  liveKeyScope,
} from "./keys.js";

const { db, bus, webhooks, pullRequests, addBot } = setupTestApp({
  webhooks: { now: () => Date.now() },
});
const service = createService({ db, bus, webhooks, pullRequests });

function team() {
  const product = projectKey();
  const owner = addBot(`writer-${product}`).actor;
  const worker = addBot(`reader-${product}`).actor;
  service.createProduct(owner, { key: product, name: product });
  const assign = (title: string) =>
    service.addTodo(owner, { product, title, assignee: worker.id });
  const send = (text: string) =>
    service.sendMessage(owner, { to: worker.id, text }).message;
  return { owner, worker, product, assign, send };
}

test("messages and items share a newest-first page, including tied timestamps, with separate cursors from messages", () => {
  const { worker, assign, send } = team();
  const oldest = atFakeTime([() => send("First")])[0];
  atFakeTime<unknown>(
    [() => assign("One"), () => send("Middle"), () => assign("Two")],
    0,
  );
  const latest = atFakeTime([() => send("Last")])[0];
  const first = service.listUnifiedInbox(worker, { limit: 2 });
  const second = service.listUnifiedInbox(worker, {
    limit: 2,
    cursor: first.nextCursor ?? "",
  });
  const third = service.listUnifiedInbox(worker, {
    limit: 2,
    cursor: second.nextCursor ?? "",
  });
  const rows = [...first.items, ...second.items, ...third.items];
  expect(rows).toHaveLength(5);
  expect(new Set(rows.map((row) => row.id)).size).toBe(5);
  expect(rows[0]).toMatchObject({ kind: "message", id: latest?.id });
  expect(rows.at(-1)).toMatchObject({ kind: "message", id: oldest?.id });
  expect(
    rows.flatMap((row) => (row.kind === "item" ? [row.title] : [])).sort(),
  ).toEqual(["One", "Two"]);
  expect(third.nextCursor).toBeNull();
  const plain = service.listInbox(worker, { limit: 1 });
  expect(plain.items[0]?.id).toBe(latest?.id);
  expect(() =>
    service.listUnifiedInbox(worker, { cursor: plain.nextCursor ?? "" }),
  ).toThrow(/cursor/);
  expect(() =>
    service.listUnifiedInbox(worker, {
      cursor: first.nextCursor ?? "",
      all: true,
    }),
  ).toThrow(/cursor/);
});

function asKey(bot: { id: string }, scope: KeyScopeInput) {
  const actor = authenticateKey(db, createKey(db, bot.id, scope).key);
  if (!actor) throw new Error("missing key");
  return actor;
}

test("listing and streaming respect current project membership, read action and inbox-only keys", () => {
  const { owner, worker, product, assign, send } = team();
  const other = projectKey();
  service.createProduct(owner, { key: other, name: other });
  const viaProject = asKey(worker, { products: [other] });
  const project = service.createProject(owner, {
    name: "Launch",
    products: [other, product],
  });
  const todo = assign("Announcement");
  const notice = service.listUnifiedInbox(worker).items[0];
  if (!notice) throw new Error("missing notice");
  const dm = send("One");
  const noRead = asKey(worker, { actions: ["issues"] });
  expect(liveKeyScope(db, noRead.keyId)?.actions).toEqual(["issues"]);
  for (const actor of [
    viaProject,
    noRead,
    asKey(worker, { inboxOnly: true }),
  ]) {
    expect(service.listUnifiedInbox(actor).items).toMatchObject([
      { kind: "message", id: dm.id },
    ]);
    expect(service.unreadItemNotices(actor)).toEqual([]);
    expect(service.unreadItemNotices(actor, notice.id)).toEqual([]);
  }
  expect(service.markRead(viaProject, [], [notice.id]).results).toEqual([
    { id: notice.id, result: "not_found", readAt: null },
  ]);
  service.addToProject(owner, project.slug, [todo.id]);
  expect(service.listUnifiedInbox(viaProject).items).toContainEqual(notice);
  expect(service.unreadItemNotices(viaProject, notice.id)).toEqual([
    { id: notice.id },
  ]);
  expect(service.unreadItemNotices(viaProject, dm.id)).toEqual([]);
  service.removeFromProject(owner, project.slug, [todo.id]);
  expect(service.unreadItemNotices(viaProject)).toEqual([]);
});

test("marking a stale, foreign or hidden notice leaves new activity unread and preserves message counts", () => {
  const { owner, worker, assign, send } = team();
  const item = assign("Draft");
  const stale = service.unreadItemNotices(worker)[0]?.id ?? "";
  service.addComment(owner, { issueId: item.id, body: "Review" });
  const fresh = service.unreadItemNotices(worker)[0]?.id ?? "";
  expect(fresh).not.toBe(stale);
  const dm = send("A");
  send("B");
  const hidden = asKey(worker, { inboxOnly: true });
  for (const caller of [
    owner,
    hidden,
    asKey(worker, { actions: ["comments"] }),
  ]) {
    expect(service.markRead(caller, [], [fresh]).results).toEqual([
      { id: fresh, result: "not_found", readAt: null },
    ]);
  }
  expect(service.markRead(worker, [dm.id, dm.id], [stale])).toMatchObject({
    results: [
      { id: dm.id, result: "read" },
      { id: stale, result: "not_found", readAt: null },
    ],
    unreadMessages: 1,
  });
  expect(() =>
    service.markRead(
      worker,
      Array.from({ length: 100 }, (_, i) => String(i)),
      [fresh],
    ),
  ).toThrow(/100/);
  expect(service.unreadItemNotices(worker)).toEqual([{ id: fresh }]);
  const marked = service.markRead(worker, [], [fresh, fresh]);
  expect(marked).toMatchObject({
    results: [{ id: fresh, result: "read", readAt: expect.any(Date) }],
    unreadMessages: 1,
  });
  expect(service.markRead(worker, [], [fresh]).results).toEqual([
    { id: fresh, result: "already_read", readAt: marked.results[0]?.readAt },
  ]);
  expect(service.unreadItemNotices(worker)).toEqual([]);
  expect(service.listUnifiedInbox(worker).items).toMatchObject([
    { kind: "message", text: "B" },
  ]);
  expect(service.listUnifiedInbox(worker, { all: true }).items).toContainEqual(
    expect.objectContaining({
      id: fresh,
      reason: "comment",
      readAt: marked.results[0]?.readAt,
    }),
  );
});

test("only a reader of the item can unfollow it, clearing the notice until an explicit mention", () => {
  const { owner, worker, product, assign } = team();
  const todo = assign("Review");
  const other = projectKey();
  service.createProduct(owner, { key: other, name: other });
  const outside = asKey(worker, { products: [other] });
  expect(() => service.unfollowItem(outside, todo.key)).toThrow(NotFoundError);
  for (const actor of [
    asKey(worker, { actions: ["issues"] }),
    asKey(worker, { inboxOnly: true }),
  ]) {
    expect(() => service.unfollowItem(actor, todo.id)).toThrow(
      ForbiddenActionError,
    );
  }
  expect(service.unreadItemNotices(worker)).toHaveLength(1);
  const reader = asKey(worker, { products: [product], actions: ["read"] });
  expect(service.unfollowItem(reader, todo.key)).toEqual({ following: false });
  expect(service.unfollowItem(reader, todo.id)).toEqual({ following: false });
  service.addComment(owner, { issueId: todo.id, body: "Continue" });
  expect(service.listUnifiedInbox(worker, { all: true }).items).toEqual([]);
  service.addComment(owner, {
    issueId: todo.id,
    body: `@${worker.displayName} please review`,
  });
  expect(service.listUnifiedInbox(worker).items).toMatchObject([
    { key: todo.key, reason: "mention" },
  ]);
});

test("a filer can mute before the first comment without muting other readers", () => {
  const { owner, worker, product } = team();
  const item = service.addTodo(owner, {
    product,
    title: "New",
    assignee: worker.id,
  });
  service.unfollowItem(owner, item.key);
  service.addComment(addBot("reviewer").actor, {
    issueId: item.id,
    body: "Review",
  });
  expect(service.listUnifiedInbox(owner, { all: true }).items).toEqual([]);
  expect(service.listUnifiedInbox(worker).items).toMatchObject([
    { key: item.key, reason: "comment" },
  ]);
});
