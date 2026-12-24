import { and, eq } from "drizzle-orm";
import { expect, test } from "vitest";
import { issue } from "../db/schema.js";
import { atFakeTimeAsync, setupTestApp } from "../test-app.js";
import { type Body, webSeed } from "./test-seed.js";
import { waitingOnYouQuery } from "./waiting-on.js";

const { request, addMember, addProject, auth, bot, db } = setupTestApp();
const seed = webSeed(request);

/** Makes item `key` wait on `name` with `ask`, as the test bot. */
async function wait(key: string, name: string | null, ask?: string) {
  const res = await request("PATCH", `/api/v1/items/${key}`, {
    json: { waiting_on: name, ...(ask !== undefined && { ask }) },
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as Body;
}

const waitingOnYou = async (cookie: string) => {
  const { status, body } = await seed.get("/waiting-on-you", cookie);
  expect(status).toBe(200);
  return body as Body;
};

const testerActor = {
  id: bot.actor.id,
  name: "tester",
  kind: "bot",
  title: null,
  photoUrl: null,
};

test("the home read lists the open items waiting on the viewer by display name, with the ask and the bot that set it", async () => {
  const product = addProject("home");
  const key = await seed.item(product.key, "todo", { title: "pick a region" });
  const set = await wait(key, "Hana Mori", "Pick a region");
  const cookie = await addMember("hana-m", [product.id], { name: "Hana Mori" });
  expect(await waitingOnYou(cookie)).toEqual({
    total: 1,
    groups: [
      {
        product: { key: product.key, name: "home" },
        items: [
          {
            key,
            title: "pick a region",
            type: "todo",
            product: { key: product.key, name: "home" },
            waitingOn: "Hana Mori",
            ask: "Pick a region",
            waitingSince: set.waitingSince,
            waitingSetBy: testerActor,
            choices: null,
          },
        ],
      },
    ],
  });
});

test.each([
  ["their GitHub login in another case", "kit-one", "KIT-ONE"],
  ["the first word of their display name", "kit-two", "kit"],
  ["their display name in another case", "kit-three", "kIT cARSON"],
])("an item waiting on %s is the viewer's", async (_, login, name) => {
  const product = addProject("names");
  const key = await seed.item(product.key, "todo");
  await wait(key, name, "Look at this");
  const cookie = await addMember(login, [product.id], { name: "Kit Carson" });
  const body = await waitingOnYou(cookie);
  expect(body.total).toBe(1);
  expect(body.groups[0].items.map((i: Body) => [i.key, i.waitingOn])).toEqual([
    [key, name],
  ]);
});

test("someone else's items, items in products the viewer can't see, and done items are left out", async () => {
  const seen = addProject("seen");
  const hidden = addProject("hidden");
  const mine = await seed.item(seen.key, "todo");
  await wait(mine, "Lou", "Mine");
  await wait(await seed.item(seen.key, "todo"), "Louise", "Not Lou");
  await wait(await seed.item(seen.key, "todo"), "Lu", "Not Lou either");
  await wait(await seed.item(hidden.key, "todo"), "Lou", "Hidden");
  const done = await seed.item(seen.key, "todo");
  await wait(done, "Lou", "Then finished");
  await request("PATCH", `/api/v1/items/${done}`, { json: { status: "done" } });
  const cookie = await addMember("lou", [seen.id], { name: "Lou Reed" });
  const body = await waitingOnYou(cookie);
  expect(body.total).toBe(1);
  expect(
    body.groups.flatMap((g: Body) => g.items.map((i: Body) => i.key)),
  ).toEqual([mine]);
});

test.each(["done", "canceled"] as const)(
  "a %s item is left out even when a write past the service leaves its wait",
  async (status) => {
    const product = addProject(`closed-${status}`);
    const open = await seed.item(product.key, "todo");
    await wait(open, "Cleo", "Still open");
    const closed = await seed.item(product.key, "todo");
    await wait(closed, "Cleo", "Closed under me");
    // no CHECK ties a closed status to no wait: only updateItem and the import clear it
    db.update(issue)
      .set({ status, completedAt: new Date() })
      .where(
        and(
          eq(issue.productId, product.id),
          eq(issue.number, Number(closed.split("-")[1])),
        ),
      )
      .run();
    const cookie = await addMember(`cleo-${status}`, [product.id], {
      name: "Cleo",
    });
    const body = await waitingOnYou(cookie);
    expect(body.total).toBe(1);
    expect(
      body.groups.flatMap((g: Body) => g.items.map((i: Body) => i.key)),
    ).toEqual([open]);
  },
);

test("a name matches ignoring the case of A-Z only: Zed matches zED, and É never matches é", async () => {
  const product = addProject("fold");
  const accented = await seed.item(product.key, "todo");
  const lowerAccent = await seed.item(product.key, "todo");
  const ascii = await seed.item(product.key, "todo");
  await wait(accented, "Émile", "Accented");
  await wait(lowerAccent, "éMILE", "Lower accent");
  await wait(ascii, "Zed", "Plain");
  const keysFor = async (login: string, name: string) => {
    const body = await waitingOnYou(
      await addMember(login, [product.id], { name }),
    );
    return body.groups.flatMap((g: Body) => g.items.map((i: Body) => i.key));
  };
  expect(await keysFor("fold-exact", "Émile")).toEqual([accented]);
  // the ASCII letters fold, the accent does not: émile reaches éMILE and not Émile
  expect(await keysFor("fold-lower", "émile")).toEqual([lowerAccent]);
  expect(await keysFor("fold-ascii", "zED")).toEqual([ascii]);
});

test("the home read finds the viewer's items through issue_waiting_on_idx, whatever names and products it matches", async () => {
  const first = addProject("plan-one");
  const second = addProject("plan-two");
  // three names to match: display name, login and first word
  const cookie = await addMember("pia-l", [first.id, second.id], {
    name: "Pia Lund",
  });
  for (const product of [first, second]) {
    for (let i = 0; i < 15; i++) await seed.item(product.key, "todo");
    await wait(await seed.item(product.key, "todo"), "Pia", "Over to you");
  }
  // the statistics `pragma optimize` gathers on a served file, which the planner weighs
  db.$client.exec("analyze");
  const viewer = await auth.resolveViewer(new Headers({ cookie }));
  if (viewer.kind !== "member") throw new Error(`signed in as ${viewer.kind}`);
  const { sql, params } = waitingOnYouQuery(db, viewer).toSQL();
  const plan = db.$client
    .prepare(`explain query plan ${sql}`)
    .all(...params) as { detail: string }[];
  expect(plan.map((r) => r.detail).join("\n")).toContain(
    "USING INDEX issue_waiting_on_idx",
  );
});

test("groups run by their longest-waiting item, rows longest waiting first, and total counts them all", async () => {
  const first = addProject("first");
  const second = addProject("second");
  const [a1, b1, a2] = await atFakeTimeAsync([
    () => seed.item(second.key, "todo"),
    () => seed.item(first.key, "todo"),
    () => seed.item(second.key, "todo"),
  ]);
  // asked in this order: second's a1, then first's b1, then second's a2
  await atFakeTimeAsync([
    () => wait(a1 as string, "Max", "One"),
    () => wait(b1 as string, "Max", "Two"),
    () => wait(a2 as string, "Max", "Three"),
  ]);
  const cookie = await addMember("max", [first.id, second.id], { name: "Max" });
  const body = await waitingOnYou(cookie);
  expect(body.total).toBe(3);
  expect(
    body.groups.map((g: Body) => [
      g.product.key,
      g.items.map((i: Body) => i.ask),
    ]),
  ).toEqual([
    [second.key, ["One", "Three"]],
    [first.key, ["Two"]],
  ]);
});

test("a viewer nothing waits on gets an empty view, and a signed-out caller a 401", async () => {
  const product = addProject("nobody");
  await wait(await seed.item(product.key, "todo"), "Somebody", "Not you");
  const cookie = await addMember("nobody-here", [product.id], {
    name: "Nadia Nobody",
  });
  expect(await waitingOnYou(cookie)).toEqual({ total: 0, groups: [] });
  const res = await request("GET", "/api/web/waiting-on-you", { key: null });
  expect(res.status).toBe(401);
});

test("a product's item list carries each row's wait, filters by waitingOn ignoring case, and offers the names with counts in their latest casing", async () => {
  const product = addProject("lists");
  const [quinn1, quinn2, rae, idle] = await atFakeTimeAsync([
    () => seed.item(product.key, "todo"),
    () => seed.item(product.key, "todo"),
    () => seed.item(product.key, "todo"),
    () => seed.item(product.key, "todo"),
  ]);
  const [set] = await atFakeTimeAsync([
    () => wait(quinn1 as string, "quinn", "First"),
    () => wait(rae as string, "Rae", "Third"),
    () => wait(quinn2 as string, "Quinn", "Second"),
  ]);
  const cookie = await addMember("lister", [product.id]);
  const all = (await seed.get(`/products/${product.key}/items`, cookie)).body;
  expect(all.waitingOn).toEqual([
    { name: "Quinn", count: 2 },
    { name: "Rae", count: 1 },
  ]);
  const row = all.items.find((i: Body) => i.key === quinn1);
  expect(row).toMatchObject({
    waitingOn: "quinn",
    ask: "First",
    waitingSince: set.waitingSince,
  });
  expect(all.items.find((i: Body) => i.key === idle)).toMatchObject({
    waitingOn: null,
    ask: null,
    waitingSince: null,
  });
  const filtered = (
    await seed.get(
      `/products/${product.key}/items?waitingOn=%20QUINN%20`,
      cookie,
    )
  ).body;
  expect(filtered.items.map((i: Body) => i.key)).toEqual([quinn2, quinn1]);
  // the options cover the whole list, whatever its filters
  expect(filtered.waitingOn).toEqual(all.waitingOn);
});

test("a project's item list and search filter by waitingOn too", async () => {
  const product = addProject("proj");
  const waiting = await seed.item(product.key, "todo", {
    title: "waiting row",
  });
  const other = await seed.item(product.key, "todo", { title: "waiting not" });
  await wait(waiting, "Sam", "Yes");
  const slug = await seed.project("Waits", [product.key], [waiting, other]);
  const cookie = await addMember("projector", [product.id]);
  const listed = (
    await seed.get(`/projects/${slug}/items?waitingOn=sam`, cookie)
  ).body;
  expect(
    listed.groups.flatMap((g: Body) => g.items.map((i: Body) => i.key)),
  ).toEqual([waiting]);
  expect(listed.waitingOn).toEqual([{ name: "Sam", count: 1 }]);
  const found = (await seed.get("/search?q=waiting&waitingOn=SAM", cookie))
    .body;
  expect(found.items.map((i: Body) => i.key)).toEqual([waiting]);
});

test("the item page carries the wait and who set it, and its timeline reads asked and cleared with the ask each time", async () => {
  const product = addProject("page");
  const key = await seed.item(product.key, "todo");
  const [first = {}, replaced = {}] = await atFakeTimeAsync(
    [
      () => wait(key, "Uma", "Pick a region"),
      () => wait(key, "Uma", "Pick a region in the EU"),
    ],
    60_000,
  );
  // a replaced ask restamps: the page must not keep the first stamp
  expect(
    Date.parse(replaced.waitingSince) - Date.parse(first.waitingSince),
  ).toBe(60_000);
  const cookie = await addMember("pager", [product.id]);
  const waiting = (await seed.get(`/items/${key}`, cookie)).body;
  expect(waiting).toMatchObject({
    waitingOn: "Uma",
    ask: "Pick a region in the EU",
    waitingSince: replaced.waitingSince,
    waitingSetBy: testerActor,
  });
  expect(waiting.waitingSince).not.toBe(first.waitingSince);
  await atFakeTimeAsync([() => wait(key, null)]);
  const cleared = (await seed.get(`/items/${key}`, cookie)).body;
  expect(cleared).toMatchObject({
    waitingOn: null,
    ask: null,
    waitingSince: null,
    waitingSetBy: null,
  });
  expect(
    cleared.timeline
      .filter((e: Body) => e.kind === "asked" || e.kind === "ask_cleared")
      .map((e: Body) => [e.kind, e.waitingOn, e.ask, e.item.waitingOn]),
  ).toEqual([
    ["asked", "Uma", "Pick a region", null],
    ["asked", "Uma", "Pick a region in the EU", null],
    ["ask_cleared", "Uma", "Pick a region in the EU", null],
  ]);
});

test("the feed reads asked on the item, with whether the item still waits, and working-now entries say whom their item waits on", async () => {
  const product = addProject("feed");
  const key = await seed.item(product.key, "todo", {
    status: "in_progress",
    title: "ship it",
  });
  await wait(key, "Vic", "Approve the post");
  const cookie = await addMember("feeder", [product.id]);
  const feed = (await seed.get(`/feed?product=${product.key}`, cookie)).body;
  expect(feed.items[0]).toMatchObject({
    kind: "asked",
    waitingOn: "Vic",
    ask: "Approve the post",
    actor: testerActor,
    product: { key: product.key },
    item: { key, title: "ship it", waitingOn: "Vic", ask: "Approve the post" },
  });
  const now = (await seed.get("/working-now", cookie)).body;
  expect(now.entries.find((e: Body) => e.item.key === key)?.item).toEqual({
    key,
    title: "ship it",
    waitingOn: "Vic",
  });
});

test("done ends the wait: the feed reads the status change and the ask cleared, and a note never waits", async () => {
  const product = addProject("ends");
  const key = await seed.item(product.key, "todo");
  await wait(key, "Wes", "Merge it");
  await request("PATCH", `/api/v1/items/${key}`, { json: { status: "done" } });
  const note = await seed.item(product.key, "note");
  const cookie = await addMember("ender", [product.id]);
  const feed = (await seed.get(`/feed?product=${product.key}`, cookie)).body;
  expect(
    feed.items
      .filter((e: Body) => e.item?.key === key)
      .slice(0, 2)
      .map((e: Body) => e.kind),
  ).toEqual(["status_changed", "ask_cleared"]);
  expect((await seed.get(`/items/${note}`, cookie)).body).toMatchObject({
    waitingOn: null,
    ask: null,
    waitingSince: null,
    waitingSetBy: null,
  });
});

test("past the 100-row cap the view holds the 100 longest waiting and total still counts every match", async () => {
  const product = addProject("capped");
  const keys: string[] = [];
  for (let i = 0; i < 101; i++) keys.push(await seed.item(product.key, "todo"));
  // one minute apart, so the last ask is the one waiting least
  await atFakeTimeAsync(
    keys.map((key) => () => wait(key, "Cap Cory", "Look")),
    60_000,
  );
  const cookie = await addMember("cap-c", [product.id], { name: "Cap Cory" });
  const body = await waitingOnYou(cookie);
  const shown = body.groups.flatMap((g: Body) =>
    g.items.map((i: Body) => i.key),
  );
  expect(body.total).toBe(101);
  expect(shown).toEqual(keys.slice(0, 100));
});

test("asks stamped alike are listed by item id, whatever order the rows were written in", async () => {
  const product = addProject("ties");
  const since = new Date(Date.now() - 3_600_000);
  // written with the highest id first, so storage order is the reverse of id order
  for (const [number, id] of [
    [1, "tie-c"],
    [2, "tie-b"],
    [3, "tie-a"],
  ] as const) {
    db.insert(issue)
      .values({
        id,
        productId: product.id,
        number,
        type: "todo",
        title: `tie ${id}`,
        createdBy: bot.actor.id,
        assigneeId: bot.actor.id,
        waitingOn: "Tie Tam",
        ask: "Look",
        waitingSince: since,
        waitingSetBy: bot.actor.id,
      })
      .run();
  }
  const cookie = await addMember("tie-t", [product.id], { name: "Tie Tam" });
  const body = await waitingOnYou(cookie);
  expect(
    body.groups.flatMap((g: Body) => g.items.map((i: Body) => i.title)),
  ).toEqual(["tie tie-a", "tie tie-b", "tie tie-c"]);
});

test("a viewer with no GitHub login is matched by display name and first word only", async () => {
  const product = addProject("nologin");
  const byLogin = await seed.item(product.key, "todo");
  const byWord = await seed.item(product.key, "todo");
  await wait(byLogin, "nl-login", "By login");
  await wait(byWord, "Nell", "By first word");
  const cookie = await addMember("nl-login", [product.id], {
    name: "Nell Quist",
  });
  const viewer = await auth.resolveViewer(new Headers({ cookie }));
  if (viewer.kind !== "member") throw new Error(`signed in as ${viewer.kind}`);
  const keysFor = (member: typeof viewer) =>
    waitingOnYouQuery(db, member)
      .all()
      .map((r) => r.key);
  expect(keysFor(viewer).sort()).toEqual([byLogin, byWord].sort());
  expect(keysFor({ ...viewer, login: null })).toEqual([byWord]);
});

test("a one-word display name matches that word in any case and not a longer name that starts with it", async () => {
  const product = addProject("oneword");
  const mine = await seed.item(product.key, "todo");
  await wait(mine, "hANA", "Yours");
  await wait(await seed.item(product.key, "todo"), "Hana Mori", "Not yours");
  const cookie = await addMember("ow-h", [product.id], { name: "Hana" });
  const body = await waitingOnYou(cookie);
  expect(body.total).toBe(1);
  expect(
    body.groups.flatMap((g: Body) => g.items.map((i: Body) => i.key)),
  ).toEqual([mine]);
});
