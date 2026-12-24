import { expect, test } from "vitest";
import { atFakeTimeAsync, setupTestApp } from "../test-app.js";
import { type Body, webSeed } from "./test-seed.js";

const { request, addMember, addProject } = setupTestApp();
const seed = webSeed(request);

const sinceLastVisit = async (cookie: string) => {
  const { status, body } = await seed.get("/since-last-visit", cookie);
  expect(status).toBe(200);
  return body as Body;
};

const markSeen = async (cookie: string, seq: number) => {
  const res = await request("POST", "/api/web/since-last-visit", {
    key: null,
    cookie,
    json: { seq },
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as Body;
};

const patch = async (key: string, json: Record<string, unknown>) => {
  const res = await request("PATCH", `/api/v1/items/${key}`, { json });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as Body;
};

/** A member of these products who has opened the home page once. */
async function visitor(login: string, products: { id: string }[]) {
  const cookie = await addMember(
    login,
    products.map((p) => p.id),
  );
  await sinceLastVisit(cookie);
  return cookie;
}

/** The keys under each heading, as [status, product key, ...item keys]. */
const shownIn = (view: Body) =>
  view.groups.map((g: Body) => [
    g.status,
    g.product.key,
    ...g.items.map((i: Body) => i.key),
  ]);

test("a first read marks what is there as seen, and the next lists what was finished and started after it", async () => {
  const p = addProject("first");
  await seed.item(p.key, "todo", { status: "done" });
  const cookie = await addMember("first-read", [p.id]);
  const [first] = await atFakeTimeAsync([() => sinceLastVisit(cookie)]);
  expect(first).toMatchObject({ finished: 0, started: 0, groups: [] });
  const started = await seed.item(p.key, "todo", {
    title: "under way",
    status: "in_progress",
  });
  const done = await seed.item(p.key, "issue", {
    title: "shipped",
    status: "done",
  });
  const next = await sinceLastVisit(cookie);
  expect(next).toEqual({
    seenAt: first?.seenAt,
    askedAfter: first?.askedAfter,
    seq: first?.seq + 4,
    finished: 1,
    started: 1,
    groups: [
      {
        status: "done",
        product: { key: p.key, name: "first" },
        total: 1,
        items: [{ key: done, title: "shipped" }],
      },
      {
        status: "in_progress",
        product: { key: p.key, name: "first" },
        total: 1,
        items: [{ key: started, title: "under way" }],
      },
    ],
  });
});

test("an item counts by where it stands now: finished then reopened, or canceled, is left out, and started then finished is only finished", async () => {
  const p = addProject("stands");
  const cookie = await visitor("stands", [p]);
  const reopened = await seed.item(p.key, "todo", { status: "done" });
  await patch(reopened, { status: "open" });
  const canceled = await seed.item(p.key, "todo", { status: "in_progress" });
  await patch(canceled, { status: "canceled" });
  const finished = await seed.item(p.key, "todo", { status: "in_progress" });
  await patch(finished, { status: "done" });
  const resumed = await seed.item(p.key, "todo", { status: "done" });
  await patch(resumed, { status: "in_progress" });
  await seed.item(p.key, "todo");
  expect(shownIn(await sinceLastVisit(cookie))).toEqual([
    ["done", p.key, finished],
    ["in_progress", p.key, resumed],
  ]);
});

test("an item finished before the marker is not listed again when only its title changes after", async () => {
  const p = addProject("retitled");
  const old = await seed.item(p.key, "todo", { status: "done" });
  const cookie = await visitor("retitled", [p]);
  await patch(old, { title: "a better title" });
  const fresh = await seed.item(p.key, "todo", { status: "done" });
  expect(shownIn(await sinceLastVisit(cookie))).toEqual([
    ["done", p.key, fresh],
  ]);
});

test("each group opens with its latest move, finished groups first", async () => {
  const [a, b] = [addProject("order a"), addProject("order b")];
  const cookie = await visitor("orderly", [a, b]);
  const a1 = await seed.item(a.key, "todo", { status: "done" });
  const b1 = await seed.item(b.key, "todo", { status: "done" });
  const b2 = await seed.item(b.key, "todo", { status: "done" });
  const a2 = await seed.item(a.key, "todo", { status: "in_progress" });
  expect(shownIn(await sinceLastVisit(cookie))).toEqual([
    ["done", b.key, b2, b1],
    ["done", a.key, a1],
    ["in_progress", a.key, a2],
  ]);
});

test("a hidden product's items are neither listed nor counted", async () => {
  const [shown, hidden] = [addProject("shown"), addProject("hidden")];
  const cookie = await visitor("half", [shown]);
  await seed.item(hidden.key, "todo", { status: "done" });
  await seed.item(hidden.key, "todo", { status: "in_progress" });
  const key = await seed.item(shown.key, "todo", { status: "done" });
  const view = await sinceLastVisit(cookie);
  expect(shownIn(view)).toEqual([["done", shown.key, key]]);
  expect(view).toMatchObject({ finished: 1, started: 0 });
});

test("askedAfter never gives the time of a hidden product's event", async () => {
  const [shown, hidden] = [addProject("told"), addProject("untold")];
  const cookie = await visitor("untold", [shown]);
  const [, , before, , , after] = await atFakeTimeAsync<Body>([
    () => seed.item(shown.key, "todo"),
    async () => markSeen(cookie, (await sinceLastVisit(cookie)).seq),
    () => sinceLastVisit(cookie),
    () => seed.item(hidden.key, "todo"),
    async () => markSeen(cookie, (await sinceLastVisit(cookie)).seq),
    () => sinceLastVisit(cookie),
  ]);
  expect(after.seq).toBeGreaterThan(before.seq);
  expect(after.askedAfter).toBe(before.askedAfter);
});

test("marking seen up to a read keeps what landed after that read, and moves only that person's marker", async () => {
  const p = addProject("seen");
  const [cookie, other] = [
    await visitor("seen-one", [p]),
    await visitor("seen-two", [p]),
  ];
  const read = await seed.item(p.key, "todo", { status: "done" });
  const onScreen = await sinceLastVisit(cookie);
  const late = await seed.item(p.key, "todo", { status: "done" });
  expect(shownIn(await markSeen(cookie, onScreen.seq))).toEqual([
    ["done", p.key, late],
  ]);
  expect(shownIn(await sinceLastVisit(cookie))).toEqual([
    ["done", p.key, late],
  ]);
  expect(shownIn(await sinceLastVisit(other))).toEqual([
    ["done", p.key, late, read],
  ]);
});

test("a marker never moves back, nor past the end of the log", async () => {
  const p = addProject("bounds");
  const cookie = await visitor("bounds", [p]);
  await seed.item(p.key, "todo", { status: "done" });
  const old = await sinceLastVisit(cookie);
  await seed.item(p.key, "todo", { status: "done" });
  const newest = await sinceLastVisit(cookie);
  const [seen, again] = await atFakeTimeAsync([
    () => markSeen(cookie, newest.seq),
    // a second tab still showing the older read
    () => markSeen(cookie, old.seq),
  ]);
  expect(seen).toMatchObject({ finished: 0, groups: [] });
  expect(seen.seenAt).not.toBe(newest.seenAt);
  expect(again).toEqual(seen);

  await markSeen(cookie, newest.seq + 1000);
  const next = await seed.item(p.key, "todo", { status: "done" });
  expect(shownIn(await sinceLastVisit(cookie))).toEqual([
    ["done", p.key, next],
  ]);
});

test("askedAfter tells an ask made since the marker from one made before it", async () => {
  const p = addProject("asks");
  const cookie = await visitor("asks", [p]);
  const [early, late] = [
    await seed.item(p.key, "todo"),
    await seed.item(p.key, "todo"),
  ];
  const ask = { waiting_on: "Justin", ask: "Pick a region" };
  let seq = 0;
  const [before, , after, view] = await atFakeTimeAsync<Body>([
    () => patch(early, ask),
    async () => {
      const read = await sinceLastVisit(cookie);
      seq = read.seq;
      return read;
    },
    // lands between the read and its mark, so the mark doesn't cover it
    () => patch(late, ask),
    () => markSeen(cookie, seq),
  ]);
  expect(before.waitingSince <= view.askedAfter).toBe(true);
  expect(after.waitingSince > view.askedAfter).toBe(true);
});

test("the lists stop at 100 of each status while the totals count them all", async () => {
  const [big, small] = [addProject("big"), addProject("small")];
  const cookie = await visitor("capped", [big, small]);
  await seed.item(small.key, "todo", { status: "done" });
  for (let i = 0; i < 101; i++)
    await seed.item(big.key, "todo", { status: "done" });
  const started = await seed.item(small.key, "todo", { status: "in_progress" });
  const view = await sinceLastVisit(cookie);
  expect(view).toMatchObject({ finished: 102, started: 1 });
  expect(
    view.groups.map((g: Body) => [g.product.key, g.total, g.items.length]),
  ).toEqual([
    [big.key, 101, 100],
    [small.key, 1, 1],
  ]);
  expect(shownIn(view).at(-1)).toEqual(["in_progress", small.key, started]);
});
