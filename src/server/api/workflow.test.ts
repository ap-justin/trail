import { beforeAll, expect, test, vi } from "vitest";
import { issueSchema } from "../../shared/schemas.js";
import { createBot } from "../service/keys.js";
import { atFakeTimeAsync, setupTestApp } from "../test-app.js";

const { db, request } = setupTestApp();

// biome-ignore lint/suspicious/noExplicitAny: loose response bodies for field reads
type Body = Record<string, any>;

let prodA: Body;
let prodB: Body;

beforeAll(async () => {
  prodA = (await (
    await request("POST", "/api/v1/products", {
      json: { key: "WFA", name: "Workflow A" },
    })
  ).json()) as Body;
  prodB = (await (
    await request("POST", "/api/v1/products", {
      json: { key: "WFB", name: "Workflow B" },
    })
  ).json()) as Body;
});

async function addTodo(
  product: string,
  title: string,
  extra: Record<string, unknown> = {},
): Promise<Body> {
  const res = await request("POST", "/api/v1/items", {
    json: { type: "todo", product, title, ...extra },
  });
  expect(res.status).toBe(201);
  return (await res.json()) as Body;
}

test("item dependencies derive workflowState, block/unblock on done and canceled, and prevent cycles", async () => {
  const a = await addTodo("WFA", "Step A");
  expect(a.workflowState).toBe("ready");
  expect(a.dependsOn).toEqual([]);
  expect(a.blockedBy).toEqual([]);
  expect(a.blocks).toEqual([]);
  expect(a.hiddenBlockers).toBe(0);

  const b = await addTodo("WFA", "Step B", { dependsOn: [a.key] });
  expect(b.workflowState).toBe("blocked");
  expect(b.dependsOn.map((d: Body) => d.key)).toEqual([a.key]);
  expect(b.blockedBy.map((d: Body) => d.key)).toEqual([a.key]);

  const c = await addTodo("WFA", "Step C", { dependsOn: [b.key] });
  expect(c.workflowState).toBe("blocked");

  const selfRes = await request("PATCH", `/api/v1/items/${a.key}`, {
    json: { addDependsOn: [a.key] },
  });
  expect(selfRes.status).toBe(422);
  expect(((await selfRes.json()) as Body).error.message).toMatch(
    /cannot depend on itself/,
  );

  const cycleRes = await request("PATCH", `/api/v1/items/${a.key}`, {
    json: { addDependsOn: [c.key] },
  });
  expect(cycleRes.status).toBe(422);
  expect(((await cycleRes.json()) as Body).error.message).toMatch(
    new RegExp(
      `Dependency cycle: ${a.key} -> ${c.key} -> ${b.key} -> ${a.key}`,
    ),
  );

  const aRead = (await (
    await request("GET", `/api/v1/items/${a.key}`)
  ).json()) as Body;
  expect(aRead.blocks.map((x: Body) => x.key)).toEqual([b.key]);

  const doneA = await request("PATCH", `/api/v1/items/${a.key}`, {
    json: { status: "done" },
  });
  expect(doneA.status).toBe(200);
  expect(((await doneA.json()) as Body).workflowState).toBe("done");

  const bAfterA = (await (
    await request("GET", `/api/v1/items/${b.key}`)
  ).json()) as Body;
  expect(bAfterA.workflowState).toBe("ready");
  expect(bAfterA.dependsOn.map((d: Body) => d.key)).toEqual([a.key]);
  expect(bAfterA.blockedBy).toEqual([]);

  await request("PATCH", `/api/v1/items/${b.key}`, {
    json: { status: "canceled" },
  });
  const cAfterB = (await (
    await request("GET", `/api/v1/items/${c.key}`)
  ).json()) as Body;
  expect(cAfterB.workflowState).toBe("ready");
  expect(cAfterB.blockedBy).toEqual([]);
});

test("notes refuse dependencies and converting an item to a note clears both directions", async () => {
  const before = await addTodo("WFA", "Before it");
  const work = await addTodo("WFA", "Base work", { dependsOn: [before.key] });
  const noteRes = await request("POST", "/api/v1/items", {
    json: {
      type: "note",
      product: "WFA",
      title: "Architecture note",
      dependsOn: [work.key],
    },
  });
  expect(noteRes.status).toBe(422);

  const note = (await (
    await request("POST", "/api/v1/items", {
      json: { type: "note", product: "WFA", title: "Real note" },
    })
  ).json()) as Body;
  expect(note.workflowState).toBeNull();

  const depNote = await request("PATCH", `/api/v1/items/${work.key}`, {
    json: { addDependsOn: [note.key] },
  });
  expect(depNote.status).toBe(422);
  expect(((await depNote.json()) as Body).error.message).toMatch(/is a note/);

  const downstream = await addTodo("WFA", "Downstream", {
    dependsOn: [work.key],
  });
  expect(downstream.workflowState).toBe("blocked");

  const toNote = await request("PATCH", `/api/v1/items/${work.key}`, {
    json: { type: "note" },
  });
  expect(toNote.status).toBe(200);
  expect(((await toNote.json()) as Body).workflowState).toBeNull();

  const downstreamAfter = (await (
    await request("GET", `/api/v1/items/${downstream.key}`)
  ).json()) as Body;
  expect(downstreamAfter.workflowState).toBe("ready");
  expect(downstreamAfter.dependsOn).toEqual([]);

  const beforeAfter = (await (
    await request("GET", `/api/v1/items/${before.key}`)
  ).json()) as Body;
  expect(beforeAfter.blocks).toEqual([]);
});

test("a scoped key replacing dependsOn swaps the prerequisites it sees and keeps the one it doesn't", async () => {
  const seen = await addTodo("WFA", "Seen");
  const other = await addTodo("WFA", "Other");
  const hidden = await addTodo("WFB", "Hidden");
  const item = await addTodo("WFA", "Replaced", {
    dependsOn: [seen.key, hidden.key],
  });
  const scoped = createBot(db, "dependency replacer", {
    scope: { products: [prodA.key] },
  });
  const replace = async (dependsOn: string[]) => {
    const res = await request("PATCH", `/api/v1/items/${item.key}`, {
      key: scoped.key,
      json: { dependsOn },
    });
    expect(res.status).toBe(200);
    const whole = (await (
      await request("GET", `/api/v1/items/${item.key}`)
    ).json()) as Body;
    return [whole.dependsOn.map((d: Body) => d.key), whole.workflowState];
  };
  expect(await replace([other.key])).toEqual([
    [other.key, hidden.key],
    "blocked",
  ]);
  expect(await replace([])).toEqual([[hidden.key], "blocked"]);
});

test("each dependency ref carries its item's own workflowState, and never whom it waits on or what for", async () => {
  const hidden = await addTodo("WFB", "Elsewhere");
  const ready = await addTodo("WFA", "Ready ref");
  const waiting = await addTodo("WFA", "Waiting ref", {
    dependsOn: [ready.key],
  });
  await request("PATCH", `/api/v1/items/${waiting.key}`, {
    json: { waiting_on: "Sam", ask: "Approve the plan" },
  });
  const blocked = await addTodo("WFA", "Blocked ref", {
    dependsOn: [hidden.key],
  });
  const started = await addTodo("WFA", "Started ref");
  await request("PATCH", `/api/v1/items/${started.key}`, {
    json: { status: "in_progress" },
  });
  const done = await addTodo("WFA", "Done ref");
  await request("PATCH", `/api/v1/items/${done.key}`, {
    json: { status: "done" },
  });
  const item = await addTodo("WFA", "Named by refs", {
    dependsOn: [ready.key, waiting.key, blocked.key, started.key, done.key],
  });
  const after = await addTodo("WFA", "After it", { dependsOn: [item.key] });

  const reader = createBot(db, "refs reader", {
    scope: { products: [prodA.key] },
  });
  const read = async (key: string) =>
    (await (
      await request("GET", `/api/v1/items/${key}`, { key: reader.key })
    ).json()) as Body;
  const body = await read(item.key);
  const states = (refs: Body[]) =>
    Object.fromEntries(refs.map((r) => [r.key, r.workflowState]));
  expect(states(body.dependsOn)).toEqual({
    [ready.key]: "ready",
    [waiting.key]: "waiting_on",
    [blocked.key]: "blocked",
    [started.key]: "in_progress",
    [done.key]: "done",
  });
  expect(states(body.blockedBy)).toEqual({
    [ready.key]: "ready",
    [waiting.key]: "waiting_on",
    [blocked.key]: "blocked",
    [started.key]: "in_progress",
  });
  expect(states(body.blocks)).toEqual({ [after.key]: "blocked" });
  expect(issueSchema.safeParse(body).error).toBeUndefined();
  expect(JSON.stringify(body)).not.toMatch(/Sam|Approve the plan/);
  for (const ref of body.dependsOn) {
    expect((await read(ref.key)).workflowState).toBe(ref.workflowState);
  }
});

test("a cycle through an item the key can't reach is refused without naming it", async () => {
  const first = await addTodo("WFA", "Loop start");
  const hidden = await addTodo("WFB", "Loop elsewhere", {
    dependsOn: [first.key],
  });
  const last = await addTodo("WFA", "Loop end", { dependsOn: [hidden.key] });
  const scoped = createBot(db, "loop closer", {
    scope: { products: [prodA.key] },
  });
  const res = await request("PATCH", `/api/v1/items/${first.key}`, {
    key: scoped.key,
    json: { addDependsOn: [last.key] },
  });
  expect(res.status).toBe(422);
  expect(((await res.json()) as Body).error.message).toBe(
    `Dependency cycle: ${first.key} -> ${last.key} -> an item this key can't reach -> ${first.key}. Remove a prerequisite to break the loop.`,
  );
});

test("an item's refs load in the same number of statements however many it has", async () => {
  const refs = [];
  for (const title of ["one", "two", "three", "four"]) {
    refs.push((await addTodo("WFA", title)).key);
  }
  const few = await addTodo("WFA", "Few", { dependsOn: refs.slice(0, 1) });
  const many = await addTodo("WFA", "Many", { dependsOn: refs });
  const statements = async (key: string) => {
    const prepare = vi.spyOn(db.$client, "prepare");
    try {
      await request("GET", `/api/v1/items/${key}`);
      return prepare.mock.calls.length;
    } finally {
      prepare.mockRestore();
    }
  };
  expect(await statements(many.key)).toBe(await statements(few.key));
});

test("project workflow computes stages, step ordering, counts, ready filter, and hidden blockers", async () => {
  const proj = (await (
    await request("POST", "/api/v1/projects", {
      json: { name: "Live Flow", slug: "live-flow", products: ["WFA", "WFB"] },
    })
  ).json()) as Body;

  const s1 = await addTodo("WFA", "Schema");
  const s2 = await addTodo("WFA", "Backend API", { dependsOn: [s1.key] });
  const s3 = await addTodo("WFB", "Cross-product UI", { dependsOn: [s1.key] });
  const s4 = await addTodo("WFA", "Ship", { dependsOn: [s2.key, s3.key] });
  const s5 = await addTodo("WFA", "Needs Justin");

  await request("PATCH", `/api/v1/items/${s1.key}`, {
    json: { status: "done" },
  });
  await request("PATCH", `/api/v1/items/${s2.key}`, {
    json: { status: "in_progress" },
  });
  await request("PATCH", `/api/v1/items/${s5.key}`, {
    json: { waiting_on: "Justin", ask: "Approve canvas" },
  });

  const addRes = await request("POST", `/api/v1/projects/${proj.slug}/items`, {
    json: { items: [s4.key, s3.key, s2.key, s1.key, s5.key] },
  });
  expect(addRes.status).toBe(200);

  // s4 is left out, so its position comes after the ones named
  const orderRes = await request("PUT", `/api/v1/projects/${proj.slug}/order`, {
    json: { items: [s5.key, s1.key, s2.key, s3.key] },
  });
  expect(orderRes.status).toBe(200);
  const ordered = (await orderRes.json()) as Body;

  expect(ordered.workflow.counts).toEqual({
    done: 1,
    inProgress: 1,
    ready: 1,
    blocked: 1,
    parked: 0,
    waitingOn: 1,
  });
  expect(ordered.workflowCounts).toEqual(ordered.workflow.counts);
  expect(
    ordered.workflow.steps.map((s: Body) => ({
      step: s.step,
      stage: s.stage,
      key: s.key,
      state: s.workflowState,
    })),
  ).toEqual([
    { step: 1, stage: 1, key: s5.key, state: "waiting_on" },
    // step 2 is s1, which is done: only counted
    { step: 3, stage: 2, key: s2.key, state: "in_progress" },
    { step: 4, stage: 2, key: s3.key, state: "ready" },
    { step: 5, stage: 3, key: s4.key, state: "blocked" },
  ]);
  expect(ordered.workflow.steps[3].blockedBy.map((b: Body) => b.key)).toEqual([
    s2.key,
    s3.key,
  ]);

  const read = (await (
    await request("GET", `/api/v1/projects/${proj.slug}`)
  ).json()) as Body;
  expect(read.workflow).toEqual(ordered.workflow);

  const readyRes = await request(
    "GET",
    `/api/v1/items?project=${proj.slug}&ready=true`,
  );
  expect(readyRes.status).toBe(200);
  const readyList = (await readyRes.json()) as Body;
  expect(readyList.items.map((i: Body) => i.key)).toEqual([s3.key]);

  // two rules meet on each of these, and only the first to apply lists it
  const waitsAndBlocked = await addTodo("WFA", "Needs Justin after Ship", {
    dependsOn: [s4.key],
  });
  await request("PATCH", `/api/v1/items/${waitsAndBlocked.key}`, {
    json: { waiting_on: "Justin", ask: "Approve launch" },
  });
  const startedAndBlocked = await addTodo("WFA", "Started before Ship", {
    dependsOn: [s4.key],
  });
  await request("PATCH", `/api/v1/items/${startedAndBlocked.key}`, {
    json: { status: "in_progress" },
  });
  await request("POST", `/api/v1/projects/${proj.slug}/items`, {
    json: { items: [waitsAndBlocked.key, startedAndBlocked.key] },
  });

  for (const [state, items] of Object.entries({
    done: [s1],
    in_progress: [s2],
    ready: [s3],
    blocked: [startedAndBlocked, s4],
    waiting_on: [waitsAndBlocked, s5],
  })) {
    const res = await request(
      "GET",
      `/api/v1/items?project=${proj.slug}&workflow_state=${state}`,
    );
    expect(res.status).toBe(200);
    expect(
      ((await res.json()) as Body).items.map((i: Body) => [
        i.key,
        i.workflowState,
      ]),
    ).toEqual(items.map((item) => [item.key, state]));
  }

  const scopedBot = createBot(db, "wfa-only", {
    scope: { products: [prodA.key] },
  });
  const sHidden = await addTodo("WFB", "Hidden blocker");
  const sBlockedByHidden = await addTodo("WFA", "Depends on WFB", {
    dependsOn: [sHidden.key],
  });
  const scopedRead = (await (
    await request("GET", `/api/v1/items/${sBlockedByHidden.key}`, {
      key: scopedBot.key,
    })
  ).json()) as Body;
  expect(scopedRead.workflowState).toBe("blocked");
  expect(scopedRead.blockedBy).toEqual([]);
  expect(scopedRead.hiddenBlockers).toBe(1);

  const scopedReady = (await (
    await request("GET", "/api/v1/items?product=WFA&ready=true", {
      key: scopedBot.key,
    })
  ).json()) as Body;
  expect(scopedReady.items.map((i: Body) => i.key)).not.toContain(
    sBlockedByHidden.key,
  );
});

test("POST /projects/:slug/status-updates stays 201 for compatibility and returns deprecated", async () => {
  const proj = (await (
    await request("POST", "/api/v1/projects", {
      json: { name: "Compat Proj", slug: "compat-proj", products: ["WFA"] },
    })
  ).json()) as Body;

  const res = await request(
    "POST",
    `/api/v1/projects/${proj.slug}/status-updates`,
    {
      json: { body: "legacy update", health: "on_track" },
    },
  );
  expect(res.status).toBe(201);
  const body = (await res.json()) as Body;
  expect(body.body).toBe("legacy update");
  expect(body.deprecated).toMatch(/deprecated.*dependsOn.*waiting_on/i);

  const prodRes = await request(
    "POST",
    `/api/v1/products/${prodB.key}/status-updates`,
    { json: { body: "product update", health: "on_track" } },
  );
  expect(prodRes.status).toBe(201);
  expect(((await prodRes.json()) as Body).deprecated).toBeUndefined();
});

test("a reorder moves the items it names to the front, keeps the others in order, and an item added later lands last", async () => {
  await request("POST", "/api/v1/projects", {
    json: { name: "Partial Order", slug: "partial-order", products: ["WFA"] },
  });
  const a = (await addTodo("WFA", "a")).key;
  const b = (await addTodo("WFA", "b")).key;
  const c = (await addTodo("WFA", "c")).key;
  const d = (await addTodo("WFA", "d")).key;
  const late = (await addTodo("WFA", "late")).key;
  const path = "/api/v1/projects/partial-order";
  const add = (items: string[]) =>
    request("POST", `${path}/items`, { json: { items } });
  const order = (items: string[]) =>
    request("PUT", `${path}/order`, { json: { items } });
  const keysOf = async (res: Response) =>
    ((await res.json()) as Body).workflow.steps.map((s: Body) => s.key);

  await add([a, b, c, d]);
  // away from the order they joined in, so only position explains the next one
  await order([d, c, b, a]);
  expect(await keysOf(await order([b]))).toEqual([b, d, c, a]);
  await add([late]);
  expect(await keysOf(await request("GET", path))).toEqual([b, d, c, a, late]);
  // the reorder reads stored positions, so an item added without one would jump ahead
  expect(await keysOf(await order([c]))).toEqual([c, b, d, a, late]);
});

test("adding, reordering and removing items answer with the updatedAt the next read gives", async () => {
  const one = (await addTodo("WFA", "one")).key;
  const two = (await addTodo("WFA", "two")).key;
  const path = "/api/v1/projects/touched";
  const [created, added, ordered, removed] = await atFakeTimeAsync(
    [
      () =>
        request("POST", "/api/v1/projects", {
          json: { name: "Touched", slug: "touched", products: ["WFA"] },
        }),
      () => request("POST", `${path}/items`, { json: { items: [one, two] } }),
      () => request("PUT", `${path}/order`, { json: { items: [two] } }),
      () => request("DELETE", `${path}/items/${one}`),
    ].map((write) => async () => {
      const answer = (await (await write()).json()) as Body;
      const read = (await (await request("GET", path)).json()) as Body;
      return {
        answered: (answer.project ?? answer).updatedAt,
        read: read.updatedAt,
      };
    }),
  );
  expect(added?.answered).toBe(added?.read);
  expect(ordered?.answered).toBe(ordered?.read);
  expect(removed?.answered).toBe(removed?.read);
  // each write moved it, so an answer from before one would differ
  expect(
    new Set([created, added, ordered, removed].map((w) => w?.read)).size,
  ).toBe(4);
});

test("order_project_items refuses notes, duplicates, and items outside the project", async () => {
  const proj = (await (
    await request("POST", "/api/v1/projects", {
      json: { name: "Order Guards", slug: "order-guards", products: ["WFA"] },
    })
  ).json()) as Body;

  const inside = await addTodo("WFA", "Inside");
  const outside = await addTodo("WFA", "Outside");
  const note = (await (
    await request("POST", "/api/v1/items", {
      json: {
        type: "note",
        product: "WFA",
        project: proj.slug,
        title: "Project note",
      },
    })
  ).json()) as Body;
  await request("POST", `/api/v1/projects/${proj.slug}/items`, {
    json: { items: [inside.key] },
  });

  expect(
    (
      await request("PUT", `/api/v1/projects/${proj.slug}/order`, {
        json: { items: [outside.key] },
      })
    ).status,
  ).toBe(422);
  expect(
    (
      await request("PUT", `/api/v1/projects/${proj.slug}/order`, {
        json: { items: [note.key] },
      })
    ).status,
  ).toBe(422);
  expect(
    (
      await request("PUT", `/api/v1/projects/${proj.slug}/order`, {
        json: { items: [inside.key, inside.key] },
      })
    ).status,
  ).toBe(422);
});
