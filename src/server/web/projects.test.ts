import { beforeAll, describe, expect, test, vi } from "vitest";
import { createBot } from "../service/keys.js";
import { setActorPhoto } from "../service/photos.js";
import { atFakeTimeAsync, setupTestApp } from "../test-app.js";
import { type Body, webSeed } from "./test-seed.js";

const { db, request, signIn, owner, addMember, addProject, addBot } =
  setupTestApp();
const { get, item, project, statusUpdate } = webSeed(request);

/** The raw JSON text of a web GET, to prove what it never contains. */
async function text(path: string, cookie: string) {
  const res = await request("GET", `/api/web${path}`, { key: null, cookie });
  return res.text();
}

// One project across a product the member sees (Alpha, Beta) and one they don't (Gamma).
let alpha: { id: string; key: string };
let beta: { id: string; key: string };
let gamma: { id: string; key: string };
let member = "";
let ownerCookie = "";
let keys: Record<string, string> = {};
beforeAll(async () => {
  alpha = addProject("Alpha");
  beta = addProject("Beta");
  gamma = addProject("Gamma");
  // keys sort A to Z in creation order, so alpha < beta < gamma
  const made = await atFakeTimeAsync([
    () => item(alpha.key, "issue"),
    () => item(alpha.key, "todo", { status: "done" }),
    () => item(beta.key, "issue", { status: "open" }),
    () => item(beta.key, "todo"),
    () => item(gamma.key, "issue"),
    () => item(gamma.key, "todo"),
  ]);
  const [a1, a2, b1, b2, g1, g2] = made as string[];
  keys = {
    a1: a1 as string,
    a2: a2 as string,
    b1: b1 as string,
    b2: b2 as string,
    g1: g1 as string,
    g2: g2 as string,
  };
  addBot("lead-bot");
  await atFakeTimeAsync([
    () =>
      project(
        "Launch",
        [alpha.key, beta.key, gamma.key],
        [a1, a2, b1, b2, g1, g2] as string[],
        { goal: "Ship it", lead: "lead-bot", targetDate: "2026-12-24" },
      ),
    () => project("Seen only", [alpha.key]),
    () => project("Gamma only", [gamma.key], [g1 as string]),
  ]);
  await statusUpdate({ project: "launch" }, "going well", "on_track");
  member = await addMember("partial", [alpha.id, beta.id]);
  ownerCookie = await signIn(owner);
});

describe("GET /projects", () => {
  test("a member sees only projects drawing from their products, each listing only those products", async () => {
    const { status, body } = await get("/projects", member);
    expect(status).toBe(200);
    expect(body.items.map((p: Body) => p.slug)).toEqual([
      "seen-only",
      "launch",
    ]);
    expect(body.items[1]).toEqual({
      slug: "launch",
      name: "Launch",
      goal: "Ship it",
      health: "on_track",
      latestStatusUpdate: expect.objectContaining({ body: "going well" }),
      lead: expect.objectContaining({ name: "lead-bot", kind: "bot" }),
      targetDate: "2026-12-24",
      products: [
        { key: alpha.key, name: "Alpha" },
        { key: beta.key, name: "Beta" },
      ],
      // alpha's triage issue and beta's open issue and open todo; gamma's never
      openCount: 3,
      // alpha's done todo and beta's two open items; triage is outside scope
      itemsDone: 1,
      itemsInProgress: 0,
      itemsInScope: 3,
      triageCount: 1,
      workflowCounts: {
        done: 1,
        inProgress: 0,
        ready: 2,
        blocked: 0,
        parked: 0,
        waitingOn: 0,
      },
      updatedAt: expect.any(String),
    });
    expect(body.nextCursor).toBeNull();
  });

  test("the owner sees every project and every product", async () => {
    const { body } = await get("/projects", ownerCookie);
    const launch = body.items.find((p: Body) => p.slug === "launch");
    expect(body.items.map((p: Body) => p.slug)).toEqual(
      expect.arrayContaining(["launch", "seen-only", "gamma-only"]),
    );
    expect(launch.products.map((p: Body) => p.key)).toEqual([
      alpha.key,
      beta.key,
      gamma.key,
    ]);
    expect(launch.openCount).toBe(5);
  });

  test("pages newest first", async () => {
    const first = await get("/projects?limit=1", member);
    expect(first.body.items.map((p: Body) => p.slug)).toEqual(["seen-only"]);
    const rest = await get(
      `/projects?limit=1&cursor=${first.body.nextCursor}`,
      member,
    );
    expect(rest.body.items.map((p: Body) => p.slug)).toEqual(["launch"]);
  });

  test("names no hidden product", async () => {
    const json = await text("/projects", member);
    expect(json).toContain(alpha.key);
    expect(json).not.toContain(gamma.key);
    expect(json).not.toContain("Gamma");
  });
});

describe("GET /projects/:slug", () => {
  test("says a product is hidden, and lists the visible ones", async () => {
    const { status, body } = await get("/projects/launch", member);
    expect(status).toBe(200);
    expect(body).toMatchObject({
      slug: "launch",
      hiddenProducts: true,
      products: [{ key: alpha.key }, { key: beta.key }],
      openCount: 3,
    });
  });

  test("hiddenProducts is false when the viewer sees every product", async () => {
    const asOwner = await get("/projects/launch", ownerCookie);
    const seen = await get("/projects/seen-only", member);
    expect(asOwner.body.hiddenProducts).toBe(false);
    expect(seen.body.hiddenProducts).toBe(false);
  });

  test("a project with none of the member's products is the same 404 as an unknown one", async () => {
    const hidden = await get("/projects/gamma-only", member);
    const unknown = await get("/projects/nope", member);
    expect(hidden.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(hidden.body.error.message).toBe("no project gamma-only");
    expect(unknown.body.error.message).toBe("no project nope");
  });

  test("names no hidden product", async () => {
    const json = await text("/projects/launch", member);
    expect(json).not.toContain(gamma.key);
    expect(json).not.toContain("Gamma");
  });
});

describe("GET /projects/:slug/items", () => {
  test("groups the visible items by product A to Z, newest first in each, with counts over visible items", async () => {
    const { status, body } = await get("/projects/launch/items", member);
    expect(status).toBe(200);
    expect(
      body.groups.map((g: Body) => [
        g.product.key,
        g.count,
        g.items.map((i: Body) => [i.key, i.type, i.status]),
      ]),
    ).toEqual([
      [
        alpha.key,
        2,
        [
          [keys.a2, "todo", "done"],
          [keys.a1, "issue", "triage"],
        ],
      ],
      [
        beta.key,
        2,
        [
          [keys.b2, "todo", "open"],
          [keys.b1, "issue", "open"],
        ],
      ],
    ]);
    expect(body.counts).toEqual({
      all: { all: 4, open: 3, in_progress: 0, done: 1, canceled: 0 },
      issue: { all: 2, open: 2, in_progress: 0, done: 0, canceled: 0 },
      todo: { all: 2, open: 1, in_progress: 0, done: 1, canceled: 0 },
      notes: { current: 0, archived: 0 },
    });
    expect(body.nextCursor).toBeNull();
  });

  test("the product filter shows one group, and the counts follow it", async () => {
    const { body } = await get(
      `/projects/launch/items?product=${beta.key.toLowerCase()}`,
      member,
    );
    expect(body.groups.map((g: Body) => g.product.key)).toEqual([beta.key]);
    expect(body.counts.all).toEqual({
      all: 2,
      open: 2,
      in_progress: 0,
      done: 0,
      canceled: 0,
    });
  });

  test("type and status filters drop the groups left empty, and group counts follow them", async () => {
    const { body } = await get(
      "/projects/launch/items?type=todo&status=open",
      member,
    );
    expect(
      body.groups.map((g: Body) => [
        g.product.key,
        g.count,
        g.items.map((i: Body) => i.key),
      ]),
    ).toEqual([[beta.key, 1, [keys.b2]]]);
    expect(body.counts.all.all).toBe(4);
  });

  test("filtering by a product the member can't see is the same 404 as one the project lacks", async () => {
    const hidden = await get(
      `/projects/launch/items?product=${gamma.key}`,
      member,
    );
    const absent = await get("/projects/launch/items?product=NOPE", member);
    expect(hidden.status).toBe(404);
    expect(absent.status).toBe(404);
    expect(hidden.body.error.message).toBe(
      absent.body.error.message.replace("NOPE", gamma.key),
    );
  });

  test("pages across groups, each group's count the same on every page", async () => {
    const first = await get("/projects/launch/items?limit=3", member);
    expect(
      first.body.groups.map((g: Body) => [
        g.product.key,
        g.count,
        g.items.length,
      ]),
    ).toEqual([
      [alpha.key, 2, 2],
      [beta.key, 2, 1],
    ]);
    const rest = await get(
      `/projects/launch/items?limit=3&cursor=${first.body.nextCursor}`,
      member,
    );
    expect(rest.body).toMatchObject({
      groups: [
        { product: { key: beta.key }, count: 2, items: [{ key: keys.b1 }] },
      ],
      nextCursor: null,
    });
  });

  test("a cursor sent with other filters than it was issued under is a 422 saying to start again without it", async () => {
    const first = await get("/projects/launch/items?limit=1", member);
    const cursor = first.body.nextCursor;
    for (const filter of ["status=done", "type=todo", `product=${beta.key}`]) {
      const res = await get(
        `/projects/launch/items?limit=1&${filter}&cursor=${cursor}`,
        member,
      );
      expect(res.status, filter).toBe(422);
      expect(res.body.error.message).toBe(
        "cursor was issued for other filters: it pages only the list it came from, so leave cursor out to start this list from its first page",
      );
    }
    const kept = await get(
      `/projects/launch/items?limit=1&cursor=${cursor}`,
      member,
    );
    expect(kept.status).toBe(200);
  });

  test("a cursor issued under a filter pages on under that filter, the product in any case", async () => {
    for (const product of [beta.key, beta.key.toLowerCase()]) {
      const first = await get(
        `/projects/launch/items?limit=1&product=${product}`,
        member,
      );
      expect(first.body.groups[0].items.map((i: Body) => i.key)).toEqual([
        keys.b2,
      ]);
      const next = await get(
        `/projects/launch/items?limit=1&product=${product}&cursor=${first.body.nextCursor}`,
        member,
      );
      expect(next.status, product).toBe(200);
      expect(next.body).toMatchObject({
        groups: [{ product: { key: beta.key }, items: [{ key: keys.b1 }] }],
        nextCursor: null,
      });
    }
    const typed = await get(
      "/projects/launch/items?limit=1&type=issue",
      member,
    );
    const nextTyped = await get(
      `/projects/launch/items?limit=1&type=issue&cursor=${typed.body.nextCursor}`,
      member,
    );
    expect(nextTyped.status).toBe(200);
    expect(
      [...typed.body.groups, ...nextTyped.body.groups].flatMap((g: Body) =>
        g.items.map((i: Body) => i.key),
      ),
    ).toEqual([keys.a1, keys.b1]);
  });

  test("a project with no items has no groups and zero counts", async () => {
    const { body } = await get("/projects/seen-only/items", member);
    expect(body.groups).toEqual([]);
    expect(body.counts.all.all).toBe(0);
  });

  test("names no hidden product, item or count", async () => {
    const json = await text("/projects/launch/items", member);
    expect(json).not.toContain(gamma.key);
    expect(json).not.toContain("Gamma");
  });

  test("an unreachable project is a 404 here too", async () => {
    const { status } = await get("/projects/gamma-only/items", member);
    expect(status).toBe(404);
  });
});

test("GET /projects/:slug/status-updates pages newest first, and 404s an unreachable project", async () => {
  await atFakeTimeAsync(
    ["one", "two"].map(
      (body) => () => statusUpdate({ project: "seen-only" }, body),
    ),
  );
  const first = await get("/projects/seen-only/status-updates?limit=1", member);
  expect(first.body.items.map((u: Body) => u.body)).toEqual(["two"]);
  const rest = await get(
    `/projects/seen-only/status-updates?limit=1&cursor=${first.body.nextCursor}`,
    member,
  );
  expect(rest.body).toMatchObject({
    items: [{ body: "one" }],
    nextCursor: null,
  });
  const hidden = await get("/projects/gamma-only/status-updates", member);
  expect(hidden.status).toBe(404);
});

describe("a person beside project-scoped keys", () => {
  test("a member invited by product sees the projects, products and counts they saw before", async () => {
    const before = await get("/projects", member);
    const launchBefore = await get("/projects/launch/items", member);
    createBot(db, "alpha project key", { scope: { projects: ["gamma-only"] } });
    createBot(db, "beta project key", {
      scope: { products: [alpha.key], projects: ["launch"] },
    });
    expect(await get("/projects", member)).toEqual(before);
    expect(await get("/projects/launch/items", member)).toEqual(launchBefore);
    expect(before.body.items[1].openCount).toBe(3);
    expect((await get("/projects/gamma-only", member)).status).toBe(404);
  });
});

describe("project progress", () => {
  const scopeOf = (p: Body) => [p.itemsInScope, p.itemsDone, p.itemsOpen];

  /** `fn` with the clock stopped at noon UTC on 2026-11-20, a date before the file's sessions were made, so none has expired. */
  async function onNov20<T>(fn: () => Promise<T>): Promise<T> {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-11-20T12:00:00Z"));
    try {
      return await fn();
    } finally {
      vi.useRealTimers();
    }
  }

  test("the detail's progress covers the viewer's products alone, triage outside scope", async () => {
    const { body } = await onNov20(() => get("/projects/launch", member));
    expect(body.progress).toMatchObject({
      itemsInScope: 3,
      itemsDone: 1,
      itemsInProgress: 0,
      itemsOpen: 2,
      itemsTriage: 1,
      itemsCanceled: 0,
      donePercent: 33,
      target: { date: "2026-12-24", status: "upcoming", daysAway: 34 },
    });
    expect(
      body.progress.byProduct.map((p: Body) => [p.key, p.inScope, p.done]),
    ).toEqual([
      [alpha.key, 1, 1],
      [beta.key, 2, 0],
    ]);
    // the same read is live for a viewer of every product
    const asOwner = await get("/projects/launch", ownerCookie);
    expect(scopeOf(asOwner.body.progress)).toEqual([4, 1, 3]);
    expect(asOwner.body.progress.byProduct).toHaveLength(3);
  });

  test("a target date in the past reads overdue by days even with every item done, and today reads today", async () => {
    const delta = addProject("Delta");
    const done = await item(delta.key, "todo", { status: "done" });
    await project("Past due", [delta.key], [done], {
      targetDate: "2026-11-15",
    });
    await project("Due today", [delta.key], [done], {
      targetDate: "2026-11-20",
    });
    const read = (slug: string) =>
      onNov20(() => get(`/projects/${slug}`, ownerCookie));
    const overdue = (await read("past-due")).body.progress;
    expect(overdue).toMatchObject({
      itemsInScope: 1,
      itemsDone: 1,
      donePercent: 100,
      target: { date: "2026-11-15", status: "overdue", daysAway: -5 },
    });
    expect((await read("due-today")).body.progress.target).toEqual({
      date: "2026-11-20",
      status: "today",
      daysAway: 0,
    });
  });

  test("the list's itemsInScope counts every product for a viewer of all", async () => {
    const { body } = await get("/projects", ownerCookie);
    const launch = body.items.find((p: Body) => p.slug === "launch");
    expect([
      launch.itemsDone,
      launch.itemsInProgress,
      launch.itemsInScope,
    ]).toEqual([1, 0, 4]);
  });

  test("history: end-of-day scope and done per UTC day through today, done on the later of completing and joining", async () => {
    const DAY = 86_400_000;
    const today = Math.floor(Date.now() / DAY) * DAY;
    const first = today - 10 * DAY;
    const iso = (day: number) =>
      new Date(first + day * DAY).toISOString().slice(0, 10);
    const on = (day: number, at = 36e5 * 9) =>
      vi.setSystemTime(first + day * DAY + at);
    const patch = (key: string, status: string) =>
      request("PATCH", `/api/v1/items/${key}`, { json: { status } });
    const add = (items: string[]) =>
      request("POST", "/api/v1/projects/history/items", { json: { items } });
    // a zone west of UTC: a local-day reading puts 23:59Z and 00:00Z on one day
    vi.stubEnv("TZ", "America/Los_Angeles");
    vi.useFakeTimers({ toFake: ["Date"] });
    let body: Body;
    try {
      on(0);
      const open = await item(alpha.key, "todo");
      const doneLater = await item(alpha.key, "todo");
      const doneBefore = await item(alpha.key, "todo");
      const canceled = await item(alpha.key, "todo");
      const triage = await item(alpha.key, "issue");
      const removed = await item(alpha.key, "todo");
      await project(
        "History",
        [alpha.key],
        [open, doneLater, canceled, triage],
      );
      on(1);
      await patch(doneBefore, "done");
      on(2);
      await patch(doneLater, "done");
      await patch(canceled, "canceled");
      await add([doneBefore]);
      on(3);
      await add([removed]);
      // joins in the last minute of day 3 and completes in the first of day 4
      on(3, 36e5 * 24 - 30_000);
      const late = await item(alpha.key, "todo");
      await add([late]);
      on(4, 30_000);
      await patch(late, "done");
      on(4);
      await request("DELETE", `/api/v1/projects/history/items/${removed}`, {});
      // the read runs on the same clock, so "today" is day 10 whenever the test runs
      on(10);
      body = (await get("/projects/history", member)).body;
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
    expect(body.history).toEqual([
      { date: iso(0), scope: 2, done: 0 },
      { date: iso(1), scope: 2, done: 0 },
      { date: iso(2), scope: 3, done: 2 },
      { date: iso(3), scope: 4, done: 2 },
      ...[4, 5, 6, 7, 8, 9, 10].map((d) => ({
        date: iso(d),
        scope: 4,
        done: 3,
      })),
    ]);
    expect(scopeOf(body.progress)).toEqual([4, 3, 1]);
  });

  test("a project with nothing in scope has no history", async () => {
    const { body } = await get("/projects/seen-only", member);
    expect(body.history).toEqual([]);
    expect(body.progress.itemsInScope).toBe(0);
  });
});

describe("a project's workflow", () => {
  const PNG = Uint8Array.from(
    Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"),
  );
  let photoUrl: string;
  let first: string;
  let second: string;
  let hidden: string;
  let outside: string;
  beforeAll(async () => {
    const pictured = addBot("pictured");
    photoUrl = setActorPhoto(db, pictured.actor.id, PNG).photoUrl;
    hidden = await item(gamma.key, "todo", { title: "Hidden work" });
    outside = await item(beta.key, "todo", { title: "Outside work" });
    first = await item(alpha.key, "todo", {
      title: "First",
      assignee: "pictured",
      dependsOn: [hidden],
    });
    second = await item(beta.key, "todo", {
      title: "Second",
      dependsOn: [first, outside],
    });
    const asked = await item(alpha.key, "todo", { title: "Asked" });
    const waits = await request("PATCH", `/api/v1/items/${asked}`, {
      json: { waiting_on: "Sam", ask: "Pick a region" },
    });
    expect(waits.status).toBe(200);
    const finished = await item(alpha.key, "todo", {
      title: "Finished",
      status: "done",
    });
    await project(
      "Flow",
      [alpha.key, beta.key, gamma.key],
      [second, first, hidden, asked, finished],
    );
  });

  test("a member reads its steps in order, done ones included, a hidden prerequisite as a count alone", async () => {
    const { body } = await get("/projects/flow", member);
    const { counts, steps } = body.workflow;
    expect(counts).toEqual({
      done: 1,
      inProgress: 0,
      ready: 0,
      blocked: 2,
      parked: 0,
      waitingOn: 1,
    });
    expect(
      steps.map((s: Body) => [s.step, s.stage, s.title, s.workflowState]),
    ).toEqual([
      [1, 1, "First", "blocked"],
      [2, 1, "Asked", "waiting_on"],
      [3, 1, "Finished", "done"],
      [4, 2, "Second", "blocked"],
    ]);
    expect(steps[0]).toMatchObject({
      key: first,
      product: alpha.key,
      assignee: { name: "pictured", kind: "bot", photoUrl },
      dependsOn: [],
      blockedBy: [],
      hiddenBlockers: 1,
      blocks: [second],
    });
    expect(steps[1]).toMatchObject({ waitingOn: "Sam", ask: "Pick a region" });
    expect(steps[3]).toMatchObject({
      dependsOn: [first],
      blockedBy: [
        { key: first, inProject: true },
        { key: outside, inProject: false },
      ],
      hiddenBlockers: 0,
    });
    const json = await text("/projects/flow", member);
    expect(json).not.toContain(gamma.key);
    expect(json).not.toContain("Hidden work");
  });

  test("the owner reads the prerequisite a member doesn't see", async () => {
    const { body } = await get("/projects/flow", ownerCookie);
    const step = body.workflow.steps.find((s: Body) => s.key === first);
    expect(step).toMatchObject({
      dependsOn: [hidden],
      blockedBy: [{ key: hidden, title: "Hidden work" }],
      hiddenBlockers: 0,
    });
  });

  test("the list's counts are the page's", async () => {
    const list = await get("/projects", member);
    const page = await get("/projects/flow", member);
    const row = list.body.items.find((p: Body) => p.slug === "flow");
    expect(row.workflowCounts).toEqual(page.body.workflow.counts);
    expect(page.body.workflowCounts).toEqual(page.body.workflow.counts);
  });
});
