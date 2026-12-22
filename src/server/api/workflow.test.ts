import { beforeAll, expect, test, vi } from "vitest";
import { issueSchema } from "../../shared/schemas.js";
import { createBot } from "../service/keys.js";
import { setupTestApp } from "../test-app.js";

const { db, bot, request } = setupTestApp();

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

  // self-dependency refused
  const selfRes = await request("PATCH", `/api/v1/items/${a.key}`, {
    json: { addDependsOn: [a.key] },
  });
  expect(selfRes.status).toBe(422);
  expect(((await selfRes.json()) as Body).error.message).toMatch(
    /cannot depend on itself/,
  );

  // 3-node transitive cycle A -> C -> B -> A refused with cycle path
  const cycleRes = await request("PATCH", `/api/v1/items/${a.key}`, {
    json: { addDependsOn: [c.key] },
  });
  expect(cycleRes.status).toBe(422);
  expect(((await cycleRes.json()) as Body).error.message).toMatch(
    new RegExp(
      `Dependency cycle: ${a.key} -> ${c.key} -> ${b.key} -> ${a.key}`,
    ),
  );

  // A shows it blocks B
  const aRead = (await (
    await request("GET", `/api/v1/items/${a.key}`)
  ).json()) as Body;
  expect(aRead.blocks.map((x: Body) => x.key)).toEqual([b.key]);

  // Completing A makes B ready while C stays blocked by B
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

  // Canceling B unblocks C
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
  const work = await addTodo("WFA", "Base work");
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

  // work cannot depend on a note
  const depNote = await request("PATCH", `/api/v1/items/${work.key}`, {
    json: { addDependsOn: [note.key] },
  });
  expect(depNote.status).toBe(422);
  expect(((await depNote.json()) as Body).error.message).toMatch(/is a note/);

  // convert a blocker into a note -> clears both incoming and outgoing dependencies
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

  // Explicit reorder: put s5 first, then s1, s2, s3, s4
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
    { step: 2, stage: 1, key: s1.key, state: "done" },
    { step: 3, stage: 2, key: s2.key, state: "in_progress" },
    { step: 4, stage: 2, key: s3.key, state: "ready" },
    { step: 5, stage: 3, key: s4.key, state: "blocked" },
  ]);
  expect(ordered.workflow.steps[4].blockedBy.map((b: Body) => b.key)).toEqual([
    s2.key,
    s3.key,
  ]);

  // list_items?project=live-flow&ready=true returns only s3
  const readyRes = await request(
    "GET",
    `/api/v1/items?project=${proj.slug}&ready=true`,
  );
  expect(readyRes.status).toBe(200);
  const readyList = (await readyRes.json()) as Body;
  expect(readyList.items.map((i: Body) => i.key)).toEqual([s3.key]);

  // list_items?project=live-flow&workflow_state=blocked returns only s4
  const blockedRes = await request(
    "GET",
    `/api/v1/items?project=${proj.slug}&workflow_state=blocked`,
  );
  expect(blockedRes.status).toBe(200);
  expect(
    ((await blockedRes.json()) as Body).items.map((i: Body) => i.key),
  ).toEqual([s4.key]);

  // Scoped bot that sees only WFA sees sBlockedByHidden as blocked by a hidden blocker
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

  // product status updates remain un-deprecated
  const prodRes = await request(
    "POST",
    `/api/v1/products/${prodB.key}/status-updates`,
    { json: { body: "product update", health: "on_track" } },
  );
  expect(prodRes.status).toBe(201);
  expect(((await prodRes.json()) as Body).deprecated).toBeUndefined();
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
  expect(bot.actor.id).toBeTruthy();
});
