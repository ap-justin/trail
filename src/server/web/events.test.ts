import { count, desc, eq, max } from "drizzle-orm";
import { afterEach, expect, test, vi } from "vitest";
import {
  activityEvent,
  actor,
  session,
  user,
  webhookDelivery,
} from "../db/schema.js";
import { readEventStream, setupTestApp, TEST_OWNER } from "../test-app.js";
import { OTHER_PNG, PNG } from "../test-images.js";

const {
  app,
  db,
  bus,
  bot,
  request,
  inviteEmail,
  signInWithEmail,
  signIn,
  owner,
  addMember,
  addProject,
  addBot,
} = setupTestApp();

const ownerCookie = await signIn(owner);

/** Opens `/api/web/events` once it is listening: its first line says so. */
async function openStream(
  cookie: string,
  { query = "", lastEventId }: { query?: string; lastEventId?: number } = {},
) {
  const headers: Record<string, string> = { cookie };
  if (lastEventId !== undefined) headers["last-event-id"] = String(lastEventId);
  const res = await app.request(`/api/web/events${query}`, { headers });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("text/event-stream");
  const stream = readEventStream(res);
  expect(await stream.next()).toEqual({ comment: "connected" });
  return stream;
}

const file = async (projectId: string, title: string, key?: string) => {
  const res = await request("POST", "/api/v1/issues", {
    json: { projectId, title },
    key,
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; key: string };
};

test("a member's stream delivers its products' entries with the event's seq as id, and never a hidden product's", async () => {
  const mine = addProject("Mine");
  const hidden = addProject("Hidden");
  const stream = await openStream(await addMember("watcher", [mine.id]));

  await file(hidden.id, "secret");
  const filed = await file(mine.id, "public");

  const entry = await stream.nextEntry();
  expect(entry).toMatchObject({
    kind: "item_created",
    product: { key: mine.key },
    item: { key: filed.key, title: "public" },
    actor: { name: "tester", kind: "bot" },
  });
  expect(entry?.seq).toBeGreaterThan(0);
  await stream.cancel();
});

test("an item entry carries the item's type and product; a project's own entry reaches only a member who sees one of its products", async () => {
  const seen = addProject("Streamed");
  const unseen = addProject("Unstreamed");
  const stream = await openStream(
    await addMember("project-watcher", [seen.id]),
  );

  const todo = await request("POST", "/api/v1/items", {
    json: { type: "todo", product: seen.key, title: "planned" },
  });
  expect(await stream.nextEntry()).toMatchObject({
    kind: "item_created",
    product: { key: seen.key, name: "Streamed" },
    project: null,
    item: { key: ((await todo.json()) as { key: string }).key, type: "todo" },
  });
  await request("POST", "/api/v1/projects", {
    json: { name: "Out of sight", products: [unseen.key] },
  });
  await request("POST", "/api/v1/projects", {
    json: { name: "In sight", products: [seen.key, unseen.key] },
  });
  expect(await stream.nextEntry()).toMatchObject({
    kind: "project_created",
    product: null,
    project: { slug: "in-sight", name: "In sight" },
    item: null,
  });
  await stream.cancel();
});

test("a project filter narrows the stream to that project's events", async () => {
  const p = addProject("ProjectFiltered");
  await request("POST", "/api/v1/projects", {
    json: { name: "Watched", products: [p.key] },
  });
  await request("POST", "/api/v1/projects", {
    json: { name: "Ignored", products: [p.key] },
  });
  const stream = await openStream(ownerCookie, { query: "?project=watched" });
  await request("PATCH", "/api/v1/projects/ignored", { json: { goal: "no" } });
  await file(p.id, "not in a project");
  await request("PATCH", "/api/v1/projects/watched", { json: { goal: "yes" } });
  expect(await stream.nextEntry()).toMatchObject({
    kind: "project_updated",
    project: { slug: "watched" },
    changed: ["goal"],
  });
  await stream.cancel();
});

test("a project the member can't see is the stream's 404", async () => {
  const hidden = addProject("StreamHidden");
  await request("POST", "/api/v1/projects", {
    json: { name: "Stream hidden", products: [hidden.key] },
  });
  const res = await app.request("/api/web/events?project=stream-hidden", {
    headers: { cookie: await addMember("stream-outsider", []) },
  });
  expect(res.status).toBe(404);
});

test("a pictured bot's streamed entry carries its photoUrl", async () => {
  const p = addProject("Pictured");
  const pictured = addBot("pictured");
  const put = await app.request("/api/v1/me/photo", {
    method: "PUT",
    headers: {
      authorization: `Bearer ${pictured.key}`,
      "content-type": "image/png",
    },
    body: PNG,
  });
  expect(put.status).toBe(200);
  const { photoUrl } = (await put.json()) as { photoUrl: string };
  const stream = await openStream(ownerCookie);
  await file(p.id, "with a face", pictured.key);
  const entry = await stream.nextEntry();
  expect(entry?.actor).toMatchObject({ name: "pictured", photoUrl });
  expect(photoUrl).toMatch(/^\/api\/photos\//);
  await stream.cancel();
});

test("a replayed and a live entry show the author's current photo, replaced then cleared, not the one at filing time", async () => {
  const p = addProject("Shifting");
  const shifter = addBot("shifter");
  const putPhoto = async (body: Uint8Array) => {
    const res = await app.request("/api/v1/me/photo", {
      method: "PUT",
      headers: {
        authorization: `Bearer ${shifter.key}`,
        "content-type": "image/png",
      },
      body,
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { photoUrl: string }).photoUrl;
  };
  const first = await putPhoto(PNG);
  const live = await openStream(ownerCookie);
  await file(p.id, "filed under the first photo", shifter.key);
  const filed = await live.nextEntry();
  expect(filed?.actor).toMatchObject({ photoUrl: first });
  await live.cancel();
  const before = (filed?.seq ?? 0) - 1;

  const replay = async () => {
    const stream = await openStream(ownerCookie, { lastEventId: before });
    const entry = await stream.nextEntry();
    await stream.cancel();
    return entry;
  };

  const second = await putPhoto(OTHER_PNG);
  expect(second).not.toBe(first);
  expect((await replay())?.actor).toMatchObject({ photoUrl: second });
  const afterReplace = await openStream(ownerCookie);
  await file(p.id, "filed under the second", shifter.key);
  expect((await afterReplace.nextEntry())?.actor).toMatchObject({
    photoUrl: second,
  });
  await afterReplace.cancel();

  const cleared = await app.request("/api/v1/me/photo", {
    method: "DELETE",
    headers: { authorization: `Bearer ${shifter.key}` },
  });
  expect(cleared.status).toBe(200);
  expect((await replay())?.actor).toMatchObject({ photoUrl: null });
  const afterClear = await openStream(ownerCookie);
  await file(p.id, "filed with no photo", shifter.key);
  expect((await afterClear.nextEntry())?.actor).toMatchObject({
    photoUrl: null,
  });
  await afterClear.cancel();
});

test("an event that changed several fields arrives as several entries under one id", async () => {
  const p = addProject("Multi");
  const issue = await file(p.id, "multi");
  const stream = await openStream(ownerCookie);
  await request("PATCH", `/api/v1/issues/${issue.id}`, {
    json: { status: "in_progress", priority: 1 },
  });
  const first = await stream.nextEntry();
  const second = await stream.nextEntry();
  expect([first?.kind, second?.kind]).toEqual([
    "status_changed",
    "priority_changed",
  ]);
  expect(second?.seq).toBe(first?.seq);
  await stream.cancel();
});

test("a product removed from the member mid-stream stops delivering at once, while its others still do", async () => {
  const kept = addProject("Kept");
  const dropped = addProject("Dropped");
  const stream = await openStream(
    await addMember("shifting", [kept.id, dropped.id]),
  );

  const res = await request("PUT", "/api/web/people/shifting", {
    key: null,
    cookie: ownerCookie,
    json: { products: [kept.key] },
  });
  expect(res.status).toBe(200);
  await file(dropped.id, "gone");
  await file(kept.id, "still here");

  expect(await stream.nextEntry()).toMatchObject({
    product: { key: kept.key },
    item: { title: "still here" },
  });
  await stream.cancel();
});

test("Last-Event-ID resumes with the visible entries after it, then goes live", async () => {
  const p = addProject("Resume");
  const hidden = addProject("Elsewhere");
  const cookie = await addMember("resumer", [p.id]);
  const first = await openStream(cookie);
  await file(p.id, "seen");
  const seen = await first.nextEntry();
  await first.cancel();

  await file(p.id, "missed");
  await file(hidden.id, "never");
  const stream = await openStream(cookie, { lastEventId: seen?.seq });
  expect(await stream.nextEntry()).toMatchObject({
    item: { title: "missed" },
  });
  await file(p.id, "live");
  expect(await stream.nextEntry()).toMatchObject({ item: { title: "live" } });
  await stream.cancel();
});

test("the actor and product filters narrow the stream like the feed's", async () => {
  const a = addProject("FilterA");
  const b = addProject("FilterB");
  const other = addBot("other");
  const stream = await openStream(ownerCookie, {
    query: `?product=${a.key}&actor=${other.actor.id}`,
  });
  await file(b.id, "wrong project", other.key);
  await file(a.id, "wrong actor");
  await file(a.id, "right", other.key);
  expect(await stream.nextEntry()).toMatchObject({ item: { title: "right" } });
  await stream.cancel();
});

test("a type filter keeps only its type's items, live and on resume, and no product's or project's own entry", async () => {
  const p = addProject("StreamTyped");
  await request("POST", "/api/v1/projects", {
    json: { name: "Stream typed", products: [p.key] },
  });
  const item = async (type: string, title: string) => {
    const res = await request("POST", "/api/v1/items", {
      json: { type, product: p.key, title },
    });
    return ((await res.json()) as { key: string }).key;
  };
  const stream = await openStream(ownerCookie, {
    query: `?product=${p.key}&type=todo`,
  });
  const issue = await item("issue", "an issue");
  await request("POST", `/api/v1/products/${p.key}/status-updates`, {
    json: { body: "news", health: "on_track" },
  });
  await request("POST", `/api/v1/items/${issue}/comments`, {
    json: { body: "on the issue" },
  });
  const todo = await item("todo", "a todo");
  const live = await stream.nextEntry();
  expect(live).toMatchObject({
    kind: "item_created",
    item: { key: todo, type: "todo" },
  });
  await stream.cancel();

  await request("POST", "/api/v1/projects/stream-typed/items", {
    json: { items: [issue, todo] },
  });
  await request("PATCH", "/api/v1/projects/stream-typed", {
    json: { goal: "typed" },
  });
  const resumed = await openStream(ownerCookie, {
    query: "?type=issue",
    lastEventId: live?.seq,
  });
  expect(await resumed.nextEntry()).toMatchObject({
    kind: "added_to_project",
    item: { key: issue, type: "issue" },
  });
  await item("issue", "live issue");
  expect(await resumed.nextEntry()).toMatchObject({
    kind: "item_created",
    item: { title: "live issue", type: "issue" },
  });
  await resumed.cancel();
});

test("a type of note streams only notes, live and on resume", async () => {
  const p = addProject("StreamNotes");
  const item = async (type: string, title: string) => {
    const res = await request("POST", "/api/v1/items", {
      json: { type, product: p.key, title },
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { key: string }).key;
  };
  const stream = await openStream(ownerCookie, {
    query: `?product=${p.key}&type=note`,
  });
  await item("todo", "a todo");
  const note = await item("note", "a note");
  const live = await stream.nextEntry();
  expect(live).toMatchObject({
    kind: "item_created",
    item: { key: note, type: "note" },
  });
  await stream.cancel();

  await item("issue", "an issue");
  const later = await item("note", "a later note");
  const resumed = await openStream(ownerCookie, {
    query: `?product=${p.key}&type=note`,
    lastEventId: live?.seq,
  });
  expect(await resumed.nextEntry()).toMatchObject({
    item: { key: later, type: "note" },
  });
  await resumed.cancel();
});

test("a type filter other than issue, todo or note, or beside only=actors, is a 422", async () => {
  for (const query of ["?type=epic", "?only=actors&type=issue"]) {
    const res = await app.request(`/api/web/events${query}`, {
      headers: { cookie: ownerCookie },
    });
    expect(res.status, query).toBe(422);
  }
});

afterEach(() => {
  vi.useRealTimers();
});

test("an idle stream sends a comment line every 15 seconds", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const stream = await openStream(ownerCookie);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await stream.next()).toEqual({ comment: "heartbeat" });
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await stream.next()).toEqual({ comment: "heartbeat" });
  await stream.cancel();
});

test("a stream filtered to a quiet product still sends a comment line every 15 seconds while other products are busy", async () => {
  const quiet = addProject("Quiet");
  const busy = addProject("Busy elsewhere");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const stream = await openStream(ownerCookie, {
    query: `?product=${quiet.key}`,
  });
  for (let i = 0; i < 3; i++) {
    await vi.advanceTimersByTimeAsync(5_000);
    await file(busy.id, `busy ${i}`);
  }
  expect(await stream.next()).toEqual({ comment: "heartbeat" });
  await stream.cancel();
});

test("a member who renamed on GitHub keeps receiving its products' entries", async () => {
  const p = addProject("Renamed");
  await addMember("before-rename", [p.id], { githubId: 8101 });
  const stream = await openStream(
    await signIn("after-rename", { githubId: 8101 }),
  );
  await file(p.id, "still mine");
  expect(await stream.nextEntry()).toMatchObject({
    item: { title: "still mine" },
  });
  await stream.cancel();
});

const signOut = (cookie: string) =>
  request("POST", "/api/auth/sign-out", { key: null, cookie, json: {} });

// a removed invite ends the stream at its access event, not at a heartbeat: the test below
// "removing a member sends their open stream an access event and then ends it" holds that
test.each([
  [
    "the member signs out",
    async () => {
      const cookie = await addMember("signs-out", []);
      return { cookie, revoke: () => signOut(cookie) };
    },
  ],
  [
    "the owner signs out",
    async () => {
      const cookie = await signIn(owner);
      return { cookie, revoke: () => signOut(cookie) };
    },
  ],
])("the stream ends at the next heartbeat once %s", async (_, setup) => {
  const { cookie, revoke } = await setup();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const stream = await openStream(cookie);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await stream.next()).toEqual({ comment: "heartbeat" });
  expect((await revoke()).status).toBeLessThan(300);
  let read = false;
  const upcoming = stream.next().then((message) => {
    read = true;
    return message;
  });
  // timers are faked, so only a stream that ends or writes on its own settles this
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  expect(read, "the stream ended or wrote before the heartbeat").toBe(false);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await upcoming).toBeNull();
});

test("a signed-out member's stream ends within 15 seconds while bots keep writing elsewhere", async () => {
  const watched = addProject("Watched");
  const busy = addProject("Busy while signed out");
  const cookie = await addMember("busy-signout", [watched.id]);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const stream = await openStream(cookie);
  expect((await signOut(cookie)).status).toBeLessThan(300);
  for (let i = 0; i < 3; i++) {
    await vi.advanceTimersByTimeAsync(5_000);
    await file(busy.id, `while signed out ${i}`);
  }
  expect(await stream.next()).toBeNull();
});

test("a stream's re-check leaves its session's expiry alone, and the stream ends once the session expires", async () => {
  const cookie = await addMember("expiring", []);
  const person = db
    .select({ id: user.id })
    .from(user)
    .where(eq(user.githubLogin, "expiring"))
    .get();
  if (!person) throw new Error("no user");
  const expiresAt = () =>
    db
      .select({ at: session.expiresAt })
      .from(session)
      .where(eq(session.userId, person.id))
      .get()?.at;
  const setExpiry = (at: Date) =>
    db
      .update(session)
      .set({ expiresAt: at })
      .where(eq(session.userId, person.id))
      .run();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const stream = await openStream(cookie);
  // within better-auth's update age of expiring, so a refreshing read would push it out
  const soon = new Date(Date.now() + 3_600_000);
  setExpiry(soon);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await stream.next()).toEqual({ comment: "heartbeat" });
  expect(expiresAt()).toEqual(soon);

  setExpiry(new Date(Date.now() - 1_000));
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await stream.next()).toBeNull();
});

const newestSeq = () =>
  db
    .select({ seq: max(activityEvent.seq) })
    .from(activityEvent)
    .get()?.seq ?? 0;

test("a resume more than 500 events back gets one reset event at the newest seq instead of the replay, then live entries", async () => {
  const p = addProject("Busy");
  db.transaction((tx) => {
    for (let i = 0; i < 501; i++) {
      tx.insert(activityEvent)
        .values({
          actorId: bot.actor.id,
          subjectType: "product",
          subjectId: p.id,
          productId: p.id,
          action: "product.created",
        })
        .run();
    }
  });
  const stream = await openStream(ownerCookie, { lastEventId: 0 });
  expect(await stream.next()).toEqual({
    event: "reset",
    id: String(newestSeq()),
    data: JSON.stringify({ reason: "too_far_behind" }),
  });
  await file(p.id, "after the reset");
  expect(await stream.nextEntry()).toMatchObject({
    item: { title: "after the reset" },
  });
  await stream.cancel();
});

/** `count` project events written after the current newest seq, returned in order. */
const writeEvents = (projectId: string, count: number) =>
  db.transaction((tx) => {
    const rows = [];
    for (let i = 0; i < count; i++) {
      rows.push(
        tx
          .insert(activityEvent)
          .values({
            actorId: bot.actor.id,
            subjectType: "product",
            subjectId: projectId,
            productId: projectId,
            action: "product.created",
          })
          .returning()
          .get(),
      );
    }
    return rows;
  });

test("a resume exactly 500 events back replays all 500, with no reset", async () => {
  const p = addProject("ReplayCap");
  const since = newestSeq();
  const missed = writeEvents(p.id, 500);
  const stream = await openStream(ownerCookie, { lastEventId: since });
  for (const event of missed) {
    expect(await stream.next()).toMatchObject({ id: String(event.seq) });
  }
  await file(p.id, "after the replay");
  expect(await stream.nextEntry()).toMatchObject({
    item: { title: "after the replay" },
  });
  await stream.cancel();
});

test("a member's replay cap counts only the events it can see: 500 visible among 600 hidden replays", async () => {
  const mine = addProject("CapMine");
  const hidden = addProject("CapHidden");
  const cookie = await addMember("capped", [mine.id]);
  const since = newestSeq();
  const visible = writeEvents(mine.id, 500);
  writeEvents(hidden.id, 600);
  const stream = await openStream(cookie, { lastEventId: since });
  for (const event of visible) {
    expect(await stream.next()).toMatchObject({ id: String(event.seq) });
  }
  await file(mine.id, "live after replay");
  expect(await stream.nextEntry()).toMatchObject({
    item: { title: "live after replay" },
  });
  await stream.cancel();
});

test("a member's replay cap resets at 501 visible events", async () => {
  const mine = addProject("CapMine501");
  const cookie = await addMember("capped-over", [mine.id]);
  const since = newestSeq();
  writeEvents(mine.id, 501);
  const stream = await openStream(cookie, { lastEventId: since });
  expect(await stream.next()).toEqual({
    event: "reset",
    id: String(newestSeq()),
    data: JSON.stringify({ reason: "too_far_behind" }),
  });
  await stream.cancel();
});

test("a client exactly 1000 events behind keeps its stream and gets every entry", async () => {
  const p = addProject("QueueCap");
  const stream = await openStream(ownerCookie);
  const events = writeEvents(p.id, 1000);
  // published in one turn, so none is written before the queue is full
  for (const event of events) bus.publish(event);
  for (const event of events) {
    expect(await stream.next()).toMatchObject({ id: String(event.seq) });
  }
  await file(p.id, "after the flood");
  expect(await stream.nextEntry()).toMatchObject({
    item: { title: "after the flood" },
  });
  await stream.cancel();
});

test("a client that falls 1000 events behind gets a reset event and the stream ends", async () => {
  const p = addProject("Flood");
  await file(p.id, "flood");
  const event = db
    .select()
    .from(activityEvent)
    .where(eq(activityEvent.productId, p.id))
    .orderBy(desc(activityEvent.seq))
    .get();
  if (!event) throw new Error("no event");
  const stream = await openStream(ownerCookie);
  // published in one turn, so none is written before the queue is over its cap
  for (let i = 1; i <= 1001; i++) bus.publish({ ...event, seq: event.seq + i });
  expect(await stream.next()).toEqual({
    event: "reset",
    id: String(event.seq + 1001),
    data: JSON.stringify({ reason: "too_far_behind" }),
  });
  expect(await stream.next()).toBeNull();
});

const STREAMS_PER_PERSON = 5;

test(`a person's stream past ${STREAMS_PER_PERSON} open at once is a 429, until one of theirs closes`, async () => {
  const cookie = await addMember("many-tabs", []);
  const open = [];
  for (let i = 0; i < STREAMS_PER_PERSON; i++)
    open.push(await openStream(cookie));

  const refused = await app.request("/api/web/events", { headers: { cookie } });
  expect(refused.status).toBe(429);
  expect(await refused.json()).toEqual({
    error: { code: "too_many_streams", message: expect.any(String) },
  });
  // another person's streams are counted apart
  const others = await openStream(ownerCookie);
  await others.cancel();

  await open.pop()?.cancel();
  await vi.waitFor(async () => {
    const res = await app.request("/api/web/events", { headers: { cookie } });
    expect(res.status).toBe(200);
    open.push(readEventStream(res));
  });
  for (const stream of open) await stream.cancel();
});

test("a HEAD answers like GET with no body and holds no place", async () => {
  const cookie = await addMember("head-asker", []);
  for (let i = 0; i < STREAMS_PER_PERSON; i++) {
    const res = await app.request("/api/web/events", {
      method: "HEAD",
      headers: { cookie },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(await res.text()).toBe("");
  }
  await (await openStream(cookie)).cancel();
});

const ACTOR_STREAMS_PER_PERSON = 20;

test(`a person's actor-only streams leave their ${STREAMS_PER_PERSON} feed streams free`, async () => {
  const cookie = await addMember("many-shells", []);
  const shells = [];
  for (let i = 0; i < STREAMS_PER_PERSON + 1; i++)
    shells.push(await openStream(cookie, { query: "?only=actors" }));
  const feeds = [];
  for (let i = 0; i < STREAMS_PER_PERSON; i++)
    feeds.push(await openStream(cookie));
  const refused = await app.request("/api/web/events", { headers: { cookie } });
  expect(refused.status).toBe(429);
  for (const stream of [...shells, ...feeds]) await stream.cancel();
});

test(`a person's actor-only stream past ${ACTOR_STREAMS_PER_PERSON} is a 429, until one closes`, async () => {
  const cookie = await addMember("too-many-shells", []);
  const open = [];
  for (let i = 0; i < ACTOR_STREAMS_PER_PERSON; i++)
    open.push(await openStream(cookie, { query: "?only=actors" }));
  const refused = await app.request("/api/web/events?only=actors", {
    headers: { cookie },
  });
  expect(refused.status).toBe(429);
  expect(await refused.json()).toEqual({
    error: { code: "too_many_streams", message: expect.any(String) },
  });
  await open.pop()?.cancel();
  await vi.waitFor(async () => {
    const res = await app.request("/api/web/events?only=actors", {
      headers: { cookie },
    });
    expect(res.status).toBe(200);
    open.push(readEventStream(res));
  });
  for (const stream of open) await stream.cancel();
});

test("an actor-only stream gets actor and workflow events but no feed entries, and never subscribes to the feed", async () => {
  const p = addProject("ShellOnly");
  const pictured = addBot("shell-pictured");
  const subscribe = vi.spyOn(bus, "subscribe");
  try {
    const stream = await openStream(ownerCookie, {
      query: "?only=actors",
      lastEventId: 0,
    });
    await file(p.id, "not for the shell");
    expect(await stream.next()).toStrictEqual(workflowMessage);
    const { photoUrl } = (await (await putPhoto(pictured.key, PNG)).json()) as {
      photoUrl: string;
    };
    expect(await stream.next()).toStrictEqual(
      actorMessage(pictured.actor.id, photoUrl),
    );
    expect(subscribe).not.toHaveBeenCalled();
    await stream.cancel();
  } finally {
    subscribe.mockRestore();
  }
});

test("an actor-only stream with a product, project or actor filter is a 422", async () => {
  const p = addProject("ShellFiltered");
  for (const query of [
    `?only=actors&product=${p.key}`,
    "?only=actors&project=launch",
    `?only=actors&actor=${bot.actor.id}`,
  ]) {
    const res = await app.request(`/api/web/events${query}`, {
      headers: { cookie: ownerCookie },
    });
    expect(res.status).toBe(422);
  }
});

test("a signed-out member's actor-only stream ends within 15 seconds", async () => {
  const cookie = await addMember("shell-signout", []);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const stream = await openStream(cookie, { query: "?only=actors" });
  expect((await signOut(cookie)).status).toBeLessThan(300);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await stream.next()).toBeNull();
});

const putPhoto = (key: string, body: Uint8Array) =>
  app.request("/api/v1/me/photo", {
    method: "PUT",
    headers: { authorization: `Bearer ${key}`, "content-type": "image/png" },
    body,
  });

const clearPhoto = (key: string) =>
  app.request("/api/v1/me/photo", {
    method: "DELETE",
    headers: { authorization: `Bearer ${key}` },
  });

const actorMessage = (
  actorId: string,
  photoUrl: string | null,
  title: string | null = null,
) => ({
  event: "actor",
  data: JSON.stringify({ actorId, photoUrl, title }),
});

test("a bot's new photo, and its removal, arrive as an actor event with no id", async () => {
  const sitter = addBot("sitter");
  const stream = await openStream(ownerCookie);
  const put = await putPhoto(sitter.key, PNG);
  const { photoUrl } = (await put.json()) as { photoUrl: string };
  expect(await stream.next()).toStrictEqual(
    actorMessage(sitter.actor.id, photoUrl),
  );
  expect((await clearPhoto(sitter.key)).status).toBe(200);
  expect(await stream.next()).toStrictEqual(
    actorMessage(sitter.actor.id, null),
  );
  await stream.cancel();
});

const actorIdOf = (login: string) =>
  db.select().from(actor).where(eq(actor.githubLogin, login)).get()?.id ?? "";

test("an owner's filtered stream still gets every actor event, and a member with no shared project gets none but their own", async () => {
  const p = addProject("ActorFiltered");
  const other = addBot("filtered-other");
  const pictured = addBot("filtered-pictured");
  const filtered = await openStream(ownerCookie, {
    query: `?product=${p.key}&actor=${other.actor.id}`,
  });
  const bareCookie = await addMember("no-projects", []);
  const bare = await openStream(bareCookie);
  const bareActors = await openStream(bareCookie, { query: "?only=actors" });
  const { photoUrl } = (await (await putPhoto(pictured.key, PNG)).json()) as {
    photoUrl: string;
  };
  expect(await filtered.next()).toStrictEqual(
    actorMessage(pictured.actor.id, photoUrl),
  );
  // a member's own update closes the batch: the one before it was held back
  const own = actorIdOf("no-projects");
  bus.publishActor({ actorId: own, photoUrl: "/mine", title: null });
  for (const stream of [bare, bareActors]) {
    expect(await stream.next()).toStrictEqual(actorMessage(own, "/mine"));
    await stream.cancel();
  }
  await filtered.cancel();
});

test("a member hears of a bot acting in their projects and of people they share one with, and of no one else", async () => {
  const mine = addProject("ActorMine");
  const hidden = addProject("ActorHidden");
  const seen = addBot("seen-bot");
  const unseen = addBot("unseen-bot");
  await file(mine.id, "seen acts here", seen.key);
  await file(hidden.id, "unseen acts there", unseen.key);
  const cookie = await addMember("sharer", [mine.id]);
  await addMember("co-member", [mine.id, hidden.id]);
  await addMember("stranger", [hidden.id]);
  const stream = await openStream(cookie);
  const own = actorIdOf("sharer");
  const ownerId = actorIdOf(TEST_OWNER);
  const updates = [
    unseen.actor.id,
    seen.actor.id,
    actorIdOf("stranger"),
    actorIdOf("co-member"),
    ownerId,
    own,
  ];
  for (const actorId of updates)
    bus.publishActor({ actorId, photoUrl: "/x", title: null });
  for (const actorId of [seen.actor.id, actorIdOf("co-member"), ownerId, own]) {
    expect(await stream.next()).toStrictEqual(actorMessage(actorId, "/x"));
  }
  await stream.cancel();
});

test("an identical re-upload sends no actor event, and updates to one actor queued together arrive as its last", async () => {
  const same = addBot("same-again");
  const later = addBot("later");
  expect((await putPhoto(same.key, PNG)).status).toBe(200);
  const stream = await openStream(ownerCookie);
  expect((await putPhoto(same.key, PNG)).status).toBe(200);
  // published in one turn, so none is written before the next replaces it
  bus.publishActor({
    actorId: later.actor.id,
    photoUrl: "/first",
    title: null,
  });
  bus.publishActor({ actorId: later.actor.id, photoUrl: "/last", title: null });
  expect(await stream.next()).toStrictEqual(
    actorMessage(later.actor.id, "/last"),
  );
  const { photoUrl } = (await (await putPhoto(same.key, OTHER_PNG)).json()) as {
    photoUrl: string;
  };
  expect(await stream.next()).toStrictEqual(
    actorMessage(same.actor.id, photoUrl),
  );
  await stream.cancel();
});

test("an actor event leaves Last-Event-ID where the entries put it", async () => {
  const p = addProject("ActorResume");
  const mover = addBot("mover");
  const stream = await openStream(ownerCookie);
  await file(p.id, "before the photo");
  const before = await stream.nextEntry();
  expect((await putPhoto(mover.key, PNG)).status).toBe(200);
  expect((await stream.next())?.event).toBe("actor");
  await stream.cancel();
  await file(p.id, "after the photo");
  const resumed = await openStream(ownerCookie, { lastEventId: before?.seq });
  expect(await resumed.nextEntry()).toMatchObject({
    item: { title: "after the photo" },
  });
  await resumed.cancel();
});

test("an ended stream stops listening for actor updates", async () => {
  const unsubscribed = vi.fn();
  const subscribe = bus.subscribeActors.bind(bus);
  const spy = vi.spyOn(bus, "subscribeActors").mockImplementation((fn) => {
    const unsubscribe = subscribe(fn);
    return () => {
      unsubscribed();
      return unsubscribe();
    };
  });
  try {
    const stream = await openStream(ownerCookie);
    expect(spy).toHaveBeenCalledOnce();
    await stream.cancel();
    await vi.waitFor(() => expect(unsubscribed).toHaveBeenCalledOnce());
  } finally {
    spy.mockRestore();
  }
});

test("a photo change writes no activity event and no webhook delivery", async () => {
  const p = addProject("ActorQuiet");
  const hooked = addBot("hooked");
  const hook = await request("POST", "/api/v1/webhooks", {
    key: hooked.key,
    json: {
      url: "https://bot.example.com/actor-quiet",
      secret: "whsec_actor_quiet_0123456789abcdef",
      projects: [p.key],
    },
  });
  expect(hook.status).toBe(201);
  const rows = () => ({
    events: db.select({ n: count() }).from(activityEvent).get()?.n,
    deliveries: db.select({ n: count() }).from(webhookDelivery).get()?.n,
  });
  const before = rows();
  expect((await putPhoto(hooked.key, PNG)).status).toBe(200);
  expect((await clearPhoto(hooked.key)).status).toBe(200);
  expect(rows()).toEqual(before);
});

/** The next message that isn't a comment line: a heartbeat or the like. */
async function nextMessage(stream: Awaited<ReturnType<typeof openStream>>) {
  for (;;) {
    const message = await stream.next();
    if (message === null || message.comment === undefined) return message;
  }
}

const workMessage = (productKey: string) => ({
  event: "work",
  data: JSON.stringify({ productKey }),
});

const waitingMessage = (productKey: string) => ({
  event: "waiting",
  data: JSON.stringify({ productKey }),
});

const progressMessage = (productKey: string) => ({
  event: "progress",
  data: JSON.stringify({ productKey }),
});

/**
 * The named events up to and including the next `event`: entries and comment lines left out,
 * and `progress`, which follows most work events, unless it is the one awaited.
 */
async function untilNamed(
  stream: Awaited<ReturnType<typeof openStream>>,
  event: string,
) {
  const named = [];
  for (;;) {
    const message = await nextMessage(stream);
    if (message === null) return named;
    if (message.event === event) return [...named, message];
    if (message.event !== undefined && message.event !== "progress") {
      named.push(message);
    }
  }
}

const untilWork = (stream: Awaited<ReturnType<typeof openStream>>) =>
  untilNamed(stream, "work");

const todo = async (productKey: string, title: string) => {
  const res = await request("POST", "/api/v1/items", {
    json: { type: "todo", product: productKey, title },
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { key: string }).key;
};

const patchItem = (key: string, json: Record<string, unknown>) =>
  request("PATCH", `/api/v1/items/${key}`, { json });

test("a work event, with no id, follows an item moving into and out of in progress, and a new assignee or title on an in-progress item", async () => {
  const alpha = addProject("alpha");
  const other = addBot("other-bot");
  const stream = await openStream(await addMember("work-alpha", [alpha.id]));
  const key = await todo(alpha.key, "alpha work");
  await patchItem(key, { status: "in_progress" });
  expect(await untilWork(stream)).toStrictEqual([workMessage(alpha.key)]);
  await patchItem(key, { assignee: other.actor.id });
  expect(await untilWork(stream)).toStrictEqual([workMessage(alpha.key)]);
  await patchItem(key, { title: "alpha work, renamed" });
  expect(await untilWork(stream)).toStrictEqual([workMessage(alpha.key)]);
  await patchItem(key, { status: "done" });
  expect(await untilWork(stream)).toStrictEqual([workMessage(alpha.key)]);
  await stream.cancel();
});

test("an item created in progress sends a work event", async () => {
  const alpha = addProject("alpha");
  const beta = addProject("beta");
  const stream = await openStream(
    await addMember("work-created", [alpha.id, beta.id]),
    { query: `?product=${beta.key}` },
  );
  await todo(alpha.key, "alpha work");
  const created = db
    .select()
    .from(activityEvent)
    .where(eq(activityEvent.productId, alpha.id))
    .orderBy(desc(activityEvent.seq))
    .get();
  if (!created) throw new Error("no event");
  // no route creates an item in progress, so the event is published as one would be
  bus.publish({
    ...created,
    seq: created.seq + 1,
    payload: { ...created.payload, status: "in_progress" },
  });
  expect(await untilWork(stream)).toStrictEqual([workMessage(alpha.key)]);
  await stream.cancel();
});

test("no work event for a title edit on an open item, a comment, a todo done from open, a new assignee on an open item, an issue filed in triage, or a product the member can't see", async () => {
  const alpha = addProject("alpha");
  const beta = addProject("beta");
  const hidden = addProject("hidden");
  const other = addBot("quiet-bot");
  const key = await todo(alpha.key, "alpha work");
  const hiddenKey = await todo(hidden.key, "out of sight");
  const sentinel = await todo(beta.key, "beta work");
  const stream = await openStream(
    await addMember("work-quiet", [alpha.id, beta.id]),
  );
  await patchItem(key, { title: "alpha work, renamed" });
  await request("POST", `/api/v1/items/${key}/comments`, {
    json: { body: "just talk" },
  });
  await patchItem(key, { assignee: other.actor.id });
  await patchItem(key, { status: "done" });
  await file(alpha.id, "filed in triage");
  await patchItem(hiddenKey, { status: "in_progress" });
  await patchItem(sentinel, { status: "in_progress" });
  expect(await untilWork(stream)).toStrictEqual([workMessage(beta.key)]);
  await stream.cancel();
});

test("a stream whose filter shows the entry gets the work event after it", async () => {
  const alpha = addProject("alpha");
  const key = await todo(alpha.key, "alpha work");
  const stream = await openStream(ownerCookie, {
    query: `?product=${alpha.key}`,
  });
  await patchItem(key, { status: "in_progress" });
  const entry = await nextMessage(stream);
  expect(JSON.parse(entry?.data ?? "null")).toMatchObject({
    kind: "status_changed",
    item: { key },
  });
  expect(await nextMessage(stream)).toStrictEqual(workMessage(alpha.key));
  await stream.cancel();
});

test("an import into a visible product sends a work event, since its issues may arrive in progress", async () => {
  const importOf = (title: string) =>
    request("POST", "/api/v1/import", {
      json: {
        externalRef: "LIN-WORK",
        key: "IMPWORK",
        name: "Imported for work",
        issues: [
          {
            externalRef: "lin-1",
            title,
            status: "Todo",
            createdAt: "2026-01-02T03:04:05.000Z",
            comments: [],
          },
        ],
      },
    });
  const first = await importOf("carried over");
  expect(first.status).toBe(200);
  const imported = ((await first.json()) as { project: { id: string } }).project
    .id;
  const stream = await openStream(await addMember("work-import", [imported]));
  // a retitle on re-import is an import event, and no issue event
  expect((await importOf("carried over, renamed")).status).toBe(200);
  expect(await untilWork(stream)).toStrictEqual([workMessage("IMPWORK")]);
  await stream.cancel();
});

test("one work event per product per batch, however many of its events the batch holds", async () => {
  const alpha = addProject("alpha");
  const beta = addProject("beta");
  await todo(alpha.key, "alpha work");
  await todo(beta.key, "beta work");
  const newestOf = (productId: string) => {
    const event = db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.productId, productId))
      .orderBy(desc(activityEvent.seq))
      .get();
    if (!event) throw new Error("no event");
    return event;
  };
  const inProgress = (event: ReturnType<typeof newestOf>, seq: number) => ({
    ...event,
    seq,
    payload: { ...event.payload, status: "in_progress" },
  });
  const [forAlpha, forBeta] = [newestOf(alpha.id), newestOf(beta.id)];
  const stream = await openStream(
    await addMember("work-batch", [alpha.id, beta.id]),
  );
  // published together, so the stream drains all three as one batch
  const top = newestSeq();
  bus.publish(inProgress(forAlpha, top + 1));
  bus.publish(inProgress(forAlpha, top + 2));
  bus.publish(inProgress(forBeta, top + 3));
  expect(await untilWork(stream)).toStrictEqual([workMessage(alpha.key)]);
  // a second alpha event would come before beta's
  expect(await untilWork(stream)).toStrictEqual([workMessage(beta.key)]);
  await stream.cancel();
});

test("a progress event, with no id, follows an item finished from open, renamed while done, reopened, and started", async () => {
  const alpha = addProject("alpha");
  const key = await todo(alpha.key, "alpha work");
  const stream = await openStream(await addMember("progress", [alpha.id]));
  await patchItem(key, { status: "done" });
  expect(await stream.nextEntry()).toMatchObject({ kind: "status_changed" });
  expect(await nextMessage(stream)).toStrictEqual(progressMessage(alpha.key));
  await patchItem(key, { title: "alpha work, renamed" });
  expect(await nextMessage(stream)).toStrictEqual(progressMessage(alpha.key));
  await patchItem(key, { status: "open" });
  expect(await stream.nextEntry()).toMatchObject({ kind: "status_changed" });
  expect(await nextMessage(stream)).toStrictEqual(progressMessage(alpha.key));
  await patchItem(key, { status: "in_progress" });
  expect(await untilNamed(stream, "progress")).toStrictEqual([
    workMessage(alpha.key),
    progressMessage(alpha.key),
  ]);
  await stream.cancel();
});

test("a progress event follows a product rename and an import, since either can change what is listed", async () => {
  const alpha = addProject("alpha");
  const stream = await openStream(
    await addMember("progress-product", [alpha.id]),
  );
  const renamed = await request("PATCH", `/api/v1/products/${alpha.key}`, {
    json: { name: "alpha, renamed" },
  });
  expect(renamed.status).toBe(200);
  expect(await untilNamed(stream, "progress")).toContainEqual(
    progressMessage(alpha.key),
  );
  await stream.cancel();

  const importOf = (status: string) =>
    request("POST", "/api/v1/import", {
      json: {
        externalRef: "LIN-PROGRESS",
        key: "IMPPROG",
        name: "Imported for progress",
        issues: [
          {
            externalRef: "lin-progress-1",
            title: "carried over",
            status,
            createdAt: "2026-01-02T03:04:05.000Z",
            comments: [],
          },
        ],
      },
    });
  const first = await importOf("Todo");
  expect(first.status).toBe(200);
  const { project } = (await first.json()) as { project: { id: string } };
  const importing = await openStream(
    await addMember("progress-import", [project.id]),
  );
  expect((await importOf("Done")).status).toBe(200);
  expect(await untilNamed(importing, "progress")).toContainEqual(
    progressMessage("IMPPROG"),
  );
  await importing.cancel();
});

test("no progress event for a new item, a title edit or a cancel of an open item, a comment, or a product the member can't see", async () => {
  const alpha = addProject("alpha");
  const beta = addProject("beta");
  const hidden = addProject("hidden");
  const hiddenKey = await todo(hidden.key, "out of sight");
  const sentinel = await todo(beta.key, "beta work");
  const stream = await openStream(
    await addMember("progress-quiet", [alpha.id, beta.id]),
  );
  const key = await todo(alpha.key, "alpha work");
  await patchItem(key, { title: "alpha work, renamed" });
  await request("POST", `/api/v1/items/${key}/comments`, {
    json: { body: "just talk" },
  });
  await patchItem(key, { status: "canceled" });
  await patchItem(hiddenKey, { status: "done" });
  await patchItem(sentinel, { status: "done" });
  expect(await untilNamed(stream, "progress")).toStrictEqual([
    progressMessage(beta.key),
  ]);
  await stream.cancel();
});

const accessMessage = { event: "access", data: "{}" };

const putProducts = (login: string, products: string[]) =>
  request("PUT", `/api/web/people/${login}`, {
    key: null,
    cookie: ownerCookie,
    json: { products },
  });

/** Publishes an update to `actorId` and returns its message: a stream hearing of that actor sends anything already queued first. */
function closeBatch(actorId: string) {
  bus.publishActor({ actorId, photoUrl: "/closer", title: null });
  return actorMessage(actorId, "/closer");
}

test("a revoked product sends an access event, with no id, to each of that member's streams and to no other member's or the owner's", async () => {
  const alpha = addProject("alpha");
  const beta = addProject("beta");
  const memberCookie = await addMember("access-revoked", [alpha.id, beta.id]);
  const feed = await openStream(memberCookie);
  const shell = await openStream(memberCookie, { query: "?only=actors" });
  const otherStream = await openStream(
    await addMember("access-bystander", [alpha.id]),
  );
  const ownerStream = await openStream(ownerCookie);

  expect((await putProducts("access-revoked", [alpha.key])).status).toBe(200);

  // the bystander shares alpha and the owner hears of everyone, so all four
  // hear it; the member's own streams stay open after their access event
  const closer = closeBatch(actorIdOf("access-revoked"));
  for (const stream of [feed, shell]) {
    expect(await stream.next()).toStrictEqual(accessMessage);
    expect(await stream.next()).toStrictEqual(closer);
    await stream.cancel();
  }
  for (const stream of [otherStream, ownerStream]) {
    expect(await stream.next()).toStrictEqual(closer);
    await stream.cancel();
  }
});

test("a granted product sends an access event to the email member it was granted to, and another member's change sends them none", async () => {
  const alpha = addProject("alpha");
  const beta = addProject("beta");
  inviteEmail("access-granted@example.com", [alpha.id]);
  const granted = await openStream(
    await signInWithEmail("access-granted@example.com"),
  );
  await addMember("access-elsewhere", [alpha.id]);

  expect(
    (await putProducts("access-granted@example.com", [alpha.key, beta.key]))
      .status,
  ).toBe(200);
  expect(await granted.next()).toStrictEqual(accessMessage);

  expect((await putProducts("access-elsewhere", [beta.key])).status).toBe(200);
  const own =
    db
      .select()
      .from(actor)
      .where(eq(actor.email, "access-granted@example.com"))
      .get()?.id ?? "";
  const closer = closeBatch(own);
  expect(await granted.next()).toStrictEqual(closer);
  await granted.cancel();
});

test("removing a member sends their open stream an access event and then ends it, without waiting for the heartbeat", async () => {
  const alpha = addProject("alpha");
  // the heartbeat's re-check never fires, so only the access event's can end the stream
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const stream = await openStream(
    await addMember("access-removed", [alpha.id]),
  );
  const res = await request("DELETE", "/api/web/people/access-removed", {
    key: null,
    cookie: ownerCookie,
  });
  expect(res.status).toBe(204);
  expect(await stream.next()).toStrictEqual(accessMessage);
  expect(await stream.next()).toBeNull();
});

test("a PUT or DELETE that fails publishes no access notice, and one that succeeds publishes exactly one", async () => {
  const alpha = addProject("alpha");
  await addMember("access-failing", [alpha.id]);
  const notices: unknown[] = [];
  const unsubscribe = bus.subscribeAccess((n) => notices.push(n));

  expect((await putProducts("access-ghost", [alpha.key])).status).toBe(404);
  expect(
    (
      await request("DELETE", "/api/web/people/access-ghost", {
        key: null,
        cookie: ownerCookie,
      })
    ).status,
  ).toBe(404);
  expect((await putProducts("access-failing", ["NOPE"])).status).toBe(422);
  expect(notices).toEqual([]);

  expect((await putProducts("access-failing", [])).status).toBe(200);
  unsubscribe();
  expect(notices).toHaveLength(1);
});

test("a waiting event, with no id, follows a wait set, changed or cleared in a visible product, after the asked entry", async () => {
  const alpha = addProject("alpha");
  const hidden = addProject("hidden");
  const stream = await openStream(await addMember("waits", [alpha.id]));
  const waitingMessage = {
    event: "waiting",
    data: JSON.stringify({ productKey: alpha.key }),
  };
  await patchItem(await todo(hidden.key, "out of sight"), {
    waiting_on: "Justin",
    ask: "Not for you",
  });
  const key = await todo(alpha.key, "in sight");
  // the hidden product's wait sent nothing: the first message is this entry
  const first = await nextMessage(stream);
  expect(first?.event).toBeUndefined();
  expect(JSON.parse(first?.data ?? "null")).toMatchObject({
    kind: "item_created",
    item: { key },
  });
  await patchItem(key, { waiting_on: "Justin", ask: "Pick a region" });
  expect(await stream.nextEntry()).toMatchObject({
    kind: "asked",
    waitingOn: "Justin",
    item: { key, waitingOn: "Justin" },
  });
  expect(await nextMessage(stream)).toStrictEqual(waitingMessage);
  await patchItem(key, { status: "done" });
  expect(await stream.nextEntry()).toMatchObject({ kind: "status_changed" });
  expect(await stream.nextEntry()).toMatchObject({ kind: "ask_cleared" });
  expect(await nextMessage(stream)).toStrictEqual(waitingMessage);
  await stream.cancel();
});

test("an item created waiting sends a waiting event, and one created without a wait sends none", async () => {
  const alpha = addProject("alpha");
  const stream = await openStream(await addMember("starts", [alpha.id]));
  await todo(alpha.key, "waits on nobody");
  expect(await stream.nextEntry()).toMatchObject({ kind: "item_created" });
  const res = await request("POST", "/api/v1/items", {
    json: {
      type: "todo",
      product: alpha.key,
      title: "waits at once",
      waiting_on: "Justin",
      ask: "Pick a region",
    },
  });
  expect(res.status).toBe(201);
  // the plain todo sent nothing more: the next message is the second entry
  const entry = await nextMessage(stream);
  expect(JSON.parse(entry?.data ?? "null")).toMatchObject({
    kind: "item_created",
    item: { waitingOn: "Justin" },
  });
  expect(await nextMessage(stream)).toStrictEqual({
    event: "waiting",
    data: JSON.stringify({ productKey: alpha.key }),
  });
  await stream.cancel();
});

test("an import into a visible product sends a waiting event after its work event, since it may close an item that waits", async () => {
  const importOf = (status: string) =>
    request("POST", "/api/v1/import", {
      json: {
        externalRef: "LIN-WAIT",
        key: "IMPWAIT",
        name: "Imported for waits",
        issues: [
          {
            externalRef: "lin-1",
            title: "asked of Justin",
            status,
            createdAt: "2026-01-02T03:04:05.000Z",
            comments: [],
          },
        ],
      },
    });
  const first = await importOf("Todo");
  expect(first.status).toBe(200);
  const imported = ((await first.json()) as { project: { id: string } }).project
    .id;
  const asked = await patchItem("IMPWAIT-1", {
    waiting_on: "Justin",
    ask: "Pick a region",
  });
  expect(asked.status).toBe(200);
  const stream = await openStream(await addMember("wait-import", [imported]));
  // done in Linear: the import clears the wait, and writes no issue event
  expect((await importOf("Done")).status).toBe(200);
  expect(await untilNamed(stream, "waiting")).toStrictEqual([
    workMessage("IMPWAIT"),
    waitingMessage("IMPWAIT"),
  ]);
  await stream.cancel();
});

test("a waiting event follows any other edit to an item that waits, and none an edit to one that doesn't", async () => {
  const alpha = addProject("alpha");
  const beta = addProject("beta");
  const idle = await todo(alpha.key, "waits on no one");
  const asked = await todo(beta.key, "waits on Justin");
  await patchItem(asked, { waiting_on: "Justin", ask: "Pick a region" });
  const stream = await openStream(
    await addMember("wait-edits", [alpha.id, beta.id]),
  );
  await patchItem(idle, { title: "still waits on no one" });
  await patchItem(asked, { title: "waits on Justin, renamed" });
  expect(await untilNamed(stream, "waiting")).toStrictEqual([
    waitingMessage(beta.key),
  ]);
  await stream.cancel();
});

test("a waiting event follows a product renamed while one of its items waits, and none a rename with nothing waiting", async () => {
  const alpha = addProject("alpha");
  const beta = addProject("beta");
  await todo(alpha.key, "waits on no one");
  await patchItem(await todo(beta.key, "waits on Justin"), {
    waiting_on: "Justin",
    ask: "Pick a region",
  });
  const stream = await openStream(
    await addMember("wait-renames", [alpha.id, beta.id]),
  );
  const rename = async (key: string, name: string) => {
    const res = await request("PATCH", `/api/v1/products/${key}`, {
      json: { name },
    });
    expect(res.status, await res.clone().text()).toBe(200);
  };
  await rename(alpha.key, "alpha, renamed");
  await rename(beta.key, "beta, renamed");
  expect(await untilNamed(stream, "waiting")).toStrictEqual([
    waitingMessage(beta.key),
  ]);
  await stream.cancel();
});

const patchProduct = async (key: string, json: Record<string, unknown>) => {
  const res = await request("PATCH", `/api/v1/products/${key}`, { json });
  expect(res.status, await res.clone().text()).toBe(200);
};

const importProduct = async (key: string, status = "Todo") => {
  const res = await request("POST", "/api/v1/import", {
    json: {
      externalRef: `LIN-${key}`,
      key,
      name: `Imported ${key}`,
      issues: [
        {
          externalRef: `${key}-1`,
          title: "imported",
          status,
          createdAt: "2026-01-02T03:04:05.000Z",
          comments: [],
        },
      ],
    },
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return ((await res.json()) as { project: { id: string } }).project.id;
};

const askJustin = (key: string) =>
  patchItem(key, { waiting_on: "Justin", ask: "Pick a region" });

test("a product the viewer can't see sends no waiting event for a rename, an edit to a waiting item or an import", async () => {
  const alpha = addProject("alpha");
  const hidden = addProject("hidden");
  const hiddenWaits = await todo(hidden.key, "waits in the dark");
  await askJustin(hiddenWaits);
  const alphaItem = await todo(alpha.key, "waits in sight");
  const stream = await openStream(await addMember("wait-blind", [alpha.id]));
  await patchProduct(hidden.key, { name: "hidden, renamed" });
  await patchItem(hiddenWaits, { title: "waits in the dark, edited" });
  await importProduct("DARKIMP");
  // the visible wait is the live read: the first waiting event on the stream is alpha's
  await askJustin(alphaItem);
  expect(await untilNamed(stream, "waiting")).toStrictEqual([
    waitingMessage(alpha.key),
  ]);
  await stream.cancel();
});

test("the owner's stream gets a waiting event for a rename, an edit to a waiting item and an import, in any product", async () => {
  const beta = addProject("beta");
  const key = await todo(beta.key, "waits on Justin");
  await askJustin(key);
  const stream = await openStream(ownerCookie);
  await patchProduct(beta.key, { name: "beta, renamed" });
  expect(await untilNamed(stream, "waiting")).toStrictEqual([
    waitingMessage(beta.key),
  ]);
  await patchItem(key, { title: "waits on Justin, edited" });
  expect(await untilNamed(stream, "waiting")).toStrictEqual([
    waitingMessage(beta.key),
  ]);
  await importProduct("OWNIMP");
  expect(await untilNamed(stream, "waiting")).toStrictEqual([
    workMessage("OWNIMP"),
    waitingMessage("OWNIMP"),
  ]);
  await stream.cancel();
});

test("a product edit that isn't a rename sends no waiting event while an item waits, and a rename of it does", async () => {
  const beta = addProject("beta");
  const gamma = addProject("gamma");
  await askJustin(await todo(beta.key, "waits on Justin"));
  const gammaItem = await todo(gamma.key, "waits later");
  const stream = await openStream(
    await addMember("wait-desc", [beta.id, gamma.id]),
  );
  await patchProduct(beta.key, { description: "now with a description" });
  // a waiting event for the description edit would come before gamma's
  await askJustin(gammaItem);
  expect(await untilNamed(stream, "waiting")).toStrictEqual([
    waitingMessage(gamma.key),
  ]);
  await patchProduct(beta.key, { name: "beta, renamed" });
  expect(await untilNamed(stream, "waiting")).toStrictEqual([
    waitingMessage(beta.key),
  ]);
  await stream.cancel();
});

test("an import with nothing waiting still sends a waiting event after its work event: the import branch does not look for waits", async () => {
  const imported = await importProduct("NOWAIT");
  const stream = await openStream(
    await addMember("wait-import-idle", [imported]),
  );
  // a changed re-import: an identical one is a no-op that writes no event
  await importProduct("NOWAIT", "Done");
  expect(await untilNamed(stream, "waiting")).toStrictEqual([
    workMessage("NOWAIT"),
    waitingMessage("NOWAIT"),
  ]);
  await stream.cancel();
});

const workflowMessage = { event: "workflow", data: "{}" };

const orderProject = (slug: string, items: string[]) =>
  request("PUT", `/api/v1/projects/${slug}/order`, { json: { items } });

test("a dependency or project order change sends an actors-only stream a workflow event that names nothing", async () => {
  const alpha = addProject("alpha");
  await request("POST", "/api/v1/projects", {
    json: { name: "Workflow live", products: [alpha.key] },
  });
  const [first, second] = [
    await todo(alpha.key, "first"),
    await todo(alpha.key, "second"),
  ];
  for (const key of [first, second]) {
    await request("POST", "/api/v1/projects/workflow-live/items", {
      json: { items: [key] },
    });
  }
  await orderProject("workflow-live", [first, second]);
  const stream = await openStream(await addMember("workflow", [alpha.id]), {
    query: "?only=actors",
  });
  const me = actorIdOf("workflow");

  expect((await patchItem(second, { dependsOn: [first] })).status).toBe(200);
  expect(await stream.next()).toStrictEqual(workflowMessage);
  expect((await orderProject("workflow-live", [second, first])).status).toBe(
    200,
  );
  expect(await stream.next()).toStrictEqual(workflowMessage);
  const closer = closeBatch(me);
  expect(await stream.next()).toStrictEqual(closer);
  await stream.cancel();
});

test("swapping one other-product prerequisite for another sends a workflow event and records no activity", async () => {
  const alpha = addProject("alpha");
  const beta = addProject("beta");
  const first = await todo(beta.key, "first");
  const second = await todo(beta.key, "second");
  const item = await todo(alpha.key, "waits on beta");
  expect((await patchItem(item, { dependsOn: [first] })).status).toBe(200);
  const activity = async () =>
    (await request("GET", `/api/v1/activity?product=${alpha.key}`)).json();
  const before = await activity();
  const stream = await openStream(
    await addMember("workflow-swap", [alpha.id]),
    { query: "?only=actors" },
  );

  expect((await patchItem(item, { dependsOn: [second] })).status).toBe(200);
  expect(await stream.next()).toStrictEqual(workflowMessage);
  const closer = closeBatch(actorIdOf("workflow-swap"));
  expect(await stream.next()).toStrictEqual(closer);
  expect(await activity()).toEqual(before);
  await stream.cancel();
});

test("an item's status change sends a workflow event, a comment on it sends none, and a call that writes many events sends one", async () => {
  const alpha = addProject("alpha");
  await request("POST", "/api/v1/projects", {
    json: { name: "Workflow bulk", products: [alpha.key] },
  });
  const items = [
    await todo(alpha.key, "first"),
    await todo(alpha.key, "second"),
    await todo(alpha.key, "third"),
  ];
  const [first] = items as [string, ...string[]];
  const stream = await openStream(
    await addMember("workflow-status", [alpha.id]),
    { query: "?only=actors" },
  );
  const me = actorIdOf("workflow-status");

  expect((await patchItem(first, { status: "done" })).status).toBe(200);
  expect(await stream.next()).toStrictEqual(workflowMessage);

  const commented = await request("POST", `/api/v1/items/${first}/comments`, {
    json: { body: "shipped" },
  });
  expect(commented.status).toBe(201);
  const afterComment = closeBatch(me);
  expect(await stream.next()).toStrictEqual(afterComment);

  const added = await request("POST", "/api/v1/projects/workflow-bulk/items", {
    json: { items },
  });
  expect(added.status).toBe(200);
  expect(await stream.next()).toStrictEqual(workflowMessage);
  const afterBulk = closeBatch(me);
  expect(await stream.next()).toStrictEqual(afterBulk);
  await stream.cancel();
});

test("an item finishing in a product a member can't see sends them no workflow event, though it unblocks one they see", async () => {
  const hidden = addProject("hidden");
  const seen = addProject("seen");
  await request("POST", "/api/v1/projects", {
    json: { name: "Workflow across", products: [hidden.key, seen.key] },
  });
  const blocker = await todo(hidden.key, "blocker");
  const blocked = await todo(seen.key, "blocked");
  await request("POST", "/api/v1/projects/workflow-across/items", {
    json: { items: [blocker, blocked] },
  });
  expect((await patchItem(blocked, { dependsOn: [blocker] })).status).toBe(200);
  const outside = await openStream(
    await addMember("workflow-across", [seen.id]),
    { query: "?only=actors" },
  );
  const inside = await openStream(ownerCookie, { query: "?only=actors" });

  expect((await patchItem(blocker, { status: "done" })).status).toBe(200);
  expect(await inside.next()).toStrictEqual(workflowMessage);
  const closer = closeBatch(actorIdOf("workflow-across"));
  expect(await outside.next()).toStrictEqual(closer);
  await inside.cancel();
  await outside.cancel();
});

test("a dependency or order change in work a member can't see sends them no workflow event", async () => {
  const seen = addProject("seen");
  const hidden = addProject("hidden");
  await request("POST", "/api/v1/projects", {
    json: { name: "Workflow hidden", products: [hidden.key] },
  });
  const [first, second] = [
    await todo(hidden.key, "first"),
    await todo(hidden.key, "second"),
  ];
  await request("POST", "/api/v1/projects/workflow-hidden/items", {
    json: { items: [first, second] },
  });
  const outside = await openStream(
    await addMember("workflow-outside", [seen.id]),
    { query: "?only=actors" },
  );
  const inside = await openStream(ownerCookie, { query: "?only=actors" });

  expect((await patchItem(second, { dependsOn: [first] })).status).toBe(200);
  expect(await inside.next()).toStrictEqual(workflowMessage);
  expect((await orderProject("workflow-hidden", [second, first])).status).toBe(
    200,
  );
  expect(await inside.next()).toStrictEqual(workflowMessage);
  const closer = closeBatch(actorIdOf("workflow-outside"));
  expect(await outside.next()).toStrictEqual(closer);
  await inside.cancel();
  await outside.cancel();
});
