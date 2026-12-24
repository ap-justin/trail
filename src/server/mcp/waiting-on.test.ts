import { expect, test } from "vitest";
import { createBot } from "../service/keys.js";
import { atFakeTimeAsync, projectKey, setupTestApp } from "../test-app.js";
import { type Body, mcpClients } from "./test-client.js";

const { app, db, published } = setupTestApp();
const { connect, call, callError } = mcpClients(app);

const iso = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

/** A bot that owns one product of its own, with an MCP client and a todo in it. */
async function productBot(name: string) {
  const made = createBot(db, name);
  const client = await connect(made.key);
  const product = await call(client, "create_product", {
    key: projectKey(),
    name,
  });
  const todo = await call(client, "add_todo", { title: "pick a region" });
  return { ...made, client, product, todo };
}

test("update_item with waiting_on and ask makes the item wait on that person, stamped with when and by whom", async () => {
  const alpha = await productBot("Wade");
  const before = Date.now();
  const waiting = await call(alpha.client, "update_item", {
    item: alpha.todo.key,
    waiting_on: "Justin",
    ask: "Which region should the bucket live in?",
    full: true,
  });
  expect(waiting).toMatchObject({
    key: alpha.todo.key,
    waitingOn: "Justin",
    ask: "Which region should the bucket live in?",
    waitingSince: expect.stringMatching(iso),
    waitingSetBy: alpha.actor.id,
  });
  expect(Date.parse(waiting.waitingSince)).toBeGreaterThanOrEqual(before);
});

/** The item's issue.updated events this key reads, oldest first. */
async function updatesOf(
  client: Awaited<ReturnType<typeof connect>>,
  id: string,
) {
  const page = await call(client, "list_activity", {
    limit: 200,
    full: true,
  });
  return page.items
    .filter((e: Body) => e.subjectId === id && e.action === "issue.updated")
    .reverse();
}

const waitOf = (item: Body) => ({
  waitingOn: item.waitingOn,
  ask: item.ask,
  waitingSince: item.waitingSince,
  waitingSetBy: item.waitingSetBy,
});

test("ask alone on a waiting item replaces the ask, stamps it again and records the change", async () => {
  const alpha = await productBot("Rhea");
  // a minute apart on the fake clock: a kept stamp would read as no gap
  const [first = {}, replaced = {}] = await atFakeTimeAsync(
    [
      () =>
        call(alpha.client, "update_item", {
          item: alpha.todo.key,
          waiting_on: "Justin",
          ask: "Pick a region",
          full: true,
        }),
      () =>
        call(alpha.client, "update_item", {
          item: alpha.todo.key,
          ask: "Pick a region in the EU",
          full: true,
        }),
    ],
    60_000,
  );
  expect(replaced.waitingOn).toBe("Justin");
  expect(replaced.ask).toBe("Pick a region in the EU");
  expect(
    Date.parse(replaced.waitingSince) - Date.parse(first.waitingSince),
  ).toBe(60_000);
  const events = await updatesOf(alpha.client, alpha.todo.id);
  expect(events.map((e: Body) => e.payload)).toEqual([
    {
      waitingOn: { from: null, to: "Justin" },
      ask: { from: null, to: "Pick a region" },
      waitingSince: { from: null, to: first.waitingSince },
    },
    {
      waitingOn: { from: "Justin", to: "Justin" },
      ask: { from: "Pick a region", to: "Pick a region in the EU" },
      waitingSince: { from: first.waitingSince, to: replaced.waitingSince },
    },
  ]);
});

test.each([
  ["name and ask", undefined],
  ["name, ask and choices", ["Frankfurt", "Virginia"]],
])(
  "the same %s sent again change nothing and record nothing",
  async (sent, choices) => {
    const alpha = await productBot(`Sol${sent}`);
    const send = () =>
      call(alpha.client, "update_item", {
        item: alpha.todo.key,
        waiting_on: "Justin",
        ask: "Pick a region",
        choices,
        full: true,
      });
    // a minute apart on the fake clock: a new stamp could not read as the first
    const [first = {}, again = {}] = await atFakeTimeAsync(
      [send, send],
      60_000,
    );
    expect(waitOf(again)).toEqual(waitOf(first));
    expect(again.choices).toEqual(choices ?? null);
    expect(again.updatedAt).toBe(first.updatedAt);
    expect(await updatesOf(alpha.client, alpha.todo.id)).toHaveLength(1);
  },
);

test("waiting_on null stops the wait and clears all four fields", async () => {
  const alpha = await productBot("Tove");
  const set = await call(alpha.client, "update_item", {
    item: alpha.todo.key,
    waiting_on: "Justin",
    ask: "Pick a region",
    full: true,
  });
  const cleared = await call(alpha.client, "update_item", {
    item: alpha.todo.key,
    waiting_on: null,
    full: true,
  });
  expect(waitOf(cleared)).toEqual({
    waitingOn: null,
    ask: null,
    waitingSince: null,
    waitingSetBy: null,
  });
  const [, clear] = await updatesOf(alpha.client, alpha.todo.id);
  expect(clear.payload).toEqual({
    waitingOn: { from: "Justin", to: null },
    ask: { from: "Pick a region", to: null },
    waitingSince: { from: set.waitingSince, to: null },
  });
});

test.each([
  [
    "waiting_on without ask",
    { waiting_on: "Justin" },
    "validation_failed: waiting_on needs an ask: send ask with it, one sentence on what the person has to do, like Choose the bucket's region",
  ],
  [
    "an ask over 280 characters",
    { waiting_on: "Justin", ask: "x".repeat(281) },
    "validation_failed: ask is 281 characters, and an ask holds at most 280: send one sentence on what the person has to do, and put the detail in a comment (add_comment)",
  ],
  [
    "waiting_on null beside an ask",
    { waiting_on: null, ask: "Pick a region" },
    "validation_failed: waiting_on null stops the wait and clears the ask and its choices, so send it alone: leave ask and choices out to clear, or send waiting_on with a name to ask someone new",
  ],
  [
    "a name over 60 characters",
    { waiting_on: "J".repeat(61), ask: "Pick a region" },
    "validation_failed: waiting_on is 61 characters, and a name holds at most 60: send the person's name alone, like Justin, and put what you need from them in ask",
  ],
])("%s is refused", async (_, args, message) => {
  const alpha = await productBot(`Refused ${message.length}`);
  expect(
    await callError(alpha.client, "update_item", {
      item: alpha.todo.key,
      ...args,
    }),
  ).toBe(message);
  expect(
    waitOf(await call(alpha.client, "get_item", { item: alpha.todo.key }))
      .waitingOn,
  ).toBeNull();
});

test("ask alone on an item that waits on nobody is refused, naming waiting_on", async () => {
  const alpha = await productBot("Ulla");
  expect(
    await callError(alpha.client, "update_item", {
      item: alpha.todo.key,
      ask: "Pick a region",
    }),
  ).toBe(
    `validation_failed: ${alpha.todo.key} waits on nobody, so an ask alone has no one to ask: send waiting_on, the person's name, with it`,
  );
});

test("the name is trimmed and keeps its casing; a new casing of the same name is a change", async () => {
  const alpha = await productBot("Vera");
  const set = await call(alpha.client, "update_item", {
    item: alpha.todo.key,
    waiting_on: "  jUSTin \n",
    ask: "  Pick a region ",
  });
  expect([set.waitingOn, set.ask]).toEqual(["jUSTin", "Pick a region"]);
  const recased = await call(alpha.client, "update_item", {
    item: alpha.todo.key,
    waiting_on: "Justin",
    ask: "Pick a region",
  });
  expect(recased.waitingOn).toBe("Justin");
  expect(await updatesOf(alpha.client, alpha.todo.id)).toHaveLength(2);
});

test("a note never waits: waiting_on on a note is refused", async () => {
  const alpha = await productBot("Wren");
  const note = await call(alpha.client, "add_note", {
    product: alpha.product.key,
    title: "regions we use",
  });
  expect(
    await callError(alpha.client, "update_item", {
      item: note.key,
      waiting_on: "Justin",
      ask: "Pick a region",
    }),
  ).toBe(
    `validation_failed: ${note.key} is a note, and a note never waits on anyone: set waiting_on and ask on the issue or todo the person's answer moves along`,
  );
});

const noWait = {
  waitingOn: null,
  ask: null,
  waitingSince: null,
  waitingSetBy: null,
};

const closedRefusal = (key: string, verb: "is" | "becomes", status: string) =>
  `validation_failed: ${key} ${verb} ${status}, and a done or canceled item waits on nobody: send status open with waiting_on and ask to reopen it waiting`;

test.each(["done", "canceled"])(
  "a wait on an item that is already %s is refused and nothing is stored",
  async (status) => {
    const alpha = await productBot(`Closed ${status}`);
    await call(alpha.client, "update_item", { item: alpha.todo.key, status });
    expect(
      await callError(alpha.client, "update_item", {
        item: alpha.todo.key,
        waiting_on: "Justin",
        ask: "Pick a region",
      }),
    ).toBe(closedRefusal(alpha.todo.key, "is", status));
    expect(
      waitOf(await call(alpha.client, "get_item", { item: alpha.todo.key })),
    ).toEqual(noWait);
  },
);

test.each(["add_todo", "file_issue"])(
  "%s with waiting_on, ask and choices creates the item waiting, with no second write",
  async (tool) => {
    const alpha = await productBot(`Starts ${tool}`);
    const before = published.length;
    const made = await call(alpha.client, tool, {
      product: alpha.product.key,
      title: "move the bucket",
      waiting_on: " Justin ",
      ask: "Pick a region",
      choices: [" Frankfurt ", "Virginia"],
    });
    const wait = {
      waitingOn: "Justin",
      ask: "Pick a region",
      waitingSince: expect.stringMatching(iso),
      waitingSetBy: alpha.actor.id,
    };
    expect(waitOf(made)).toEqual(wait);
    expect(await choicesOf(alpha.client, made.key)).toEqual([
      "Frankfurt",
      "Virginia",
    ]);
    expect(
      waitOf(await call(alpha.client, "get_item", { item: made.key })),
    ).toEqual(wait);
    expect(published.slice(before)).toMatchObject([
      {
        action: "issue.created",
        subjectId: made.id,
        payload: {
          waitingOn: "Justin",
          ask: "Pick a region",
          choices: ["Frankfurt", "Virginia"],
        },
      },
    ]);
  },
);

test("add_todo retried with its idempotency_key asks once, and the key is refused for another ask", async () => {
  const alpha = await productBot("Retries");
  const todo = {
    title: "move the bucket",
    waiting_on: "Justin",
    ask: "Pick a region",
    choices: ["Frankfurt", "Virginia"],
    idempotency_key: "retry-wait",
  };
  const first = await call(alpha.client, "add_todo", todo);
  const events = published.length;
  expect(await call(alpha.client, "add_todo", todo)).toEqual(first);
  for (const change of [
    { ask: "Pick a disk" },
    { choices: ["Paris", "Virginia"] },
  ]) {
    expect(
      await callError(alpha.client, "add_todo", { ...todo, ...change }),
    ).toMatch(/idempotency key "retry-wait" was already used/);
  }
  expect(published.length).toBe(events);
});

test("a new item is refused a wait under update_item's rules, and none is created", async () => {
  const alpha = await productBot("Halves");
  const add = (args: Body) =>
    callError(alpha.client, "add_todo", { title: "never", ...args });
  expect(await add({ waiting_on: "Justin" })).toMatch(
    /waiting_on needs an ask/,
  );
  expect(await add({ ask: "Pick a region" })).toMatch(/ask needs waiting_on/);
  expect(await add({ choices: ["Frankfurt", "Virginia"] })).toMatch(
    /choices belong to an ask/,
  );
  expect(await add({ waiting_on: "J".repeat(61), ask: "Pick" })).toMatch(
    /a name holds at most 60/,
  );
  expect(await add({ waiting_on: "Justin", ask: "a".repeat(281) })).toMatch(
    /an ask holds at most 280/,
  );
  expect(
    await callError(alpha.client, "add_note", {
      product: alpha.product.key,
      title: "never",
      waiting_on: "Justin",
      ask: "Pick a region",
    }),
  ).toMatch(/a note never waits on anyone/);
  const { items } = await call(alpha.client, "list_items", {
    product: alpha.product.key,
  });
  expect(items.map((i: Body) => i.key)).toEqual([alpha.todo.key]);
});

test.each(["add_todo", "file_issue", "add_note"])(
  "%s refuses a status, saying what a new item starts in and naming update_item",
  async (tool) => {
    const alpha = await productBot(`Status ${tool}`);
    expect(
      await callError(alpha.client, tool, {
        product: alpha.product.key,
        title: "never",
        status: "in_progress",
      }),
    ).toMatch(/starts in its type's own status.*update_item/);
  },
);

test("status open with waiting_on and ask reopens a done item waiting, in one call", async () => {
  const alpha = await productBot("Reopen");
  await call(alpha.client, "update_item", {
    item: alpha.todo.key,
    status: "done",
  });
  const reopened = await call(alpha.client, "update_item", {
    item: alpha.todo.key,
    status: "open",
    waiting_on: "Justin",
    ask: "Pick a region",
    full: true,
  });
  expect(reopened).toMatchObject({
    status: "open",
    waitingOn: "Justin",
    ask: "Pick a region",
    waitingSetBy: alpha.actor.id,
  });
});

test("status done with waiting_on and ask is refused as becoming done, and the item stays open and not waiting", async () => {
  const alpha = await productBot("Closing");
  expect(
    await callError(alpha.client, "update_item", {
      item: alpha.todo.key,
      status: "done",
      waiting_on: "Justin",
      ask: "Pick a region",
    }),
  ).toBe(closedRefusal(alpha.todo.key, "becomes", "done"));
  const item = await call(alpha.client, "get_item", { item: alpha.todo.key });
  expect(item.status).toBe("open");
  expect(waitOf(item)).toEqual(noWait);
});

test("type note with waiting_on and ask on a todo is refused in the becomes wording", async () => {
  const alpha = await productBot("Noting");
  expect(
    await callError(alpha.client, "update_item", {
      item: alpha.todo.key,
      type: "note",
      waiting_on: "Justin",
      ask: "Pick a region",
    }),
  ).toBe(
    `validation_failed: type note makes ${alpha.todo.key} a note, and a note never waits on anyone: set waiting_on and ask on the issue or todo the person's answer moves along`,
  );
  const item = await call(alpha.client, "get_item", { item: alpha.todo.key });
  expect(item.type).toBe("todo");
});

test("waiting_on null on an item that waits on nobody changes nothing and records nothing", async () => {
  const alpha = await productBot("Idle");
  const before = await call(alpha.client, "get_item", {
    item: alpha.todo.key,
  });
  const after = await call(alpha.client, "update_item", {
    item: alpha.todo.key,
    waiting_on: null,
    full: true,
  });
  expect(waitOf(after)).toEqual(noWait);
  expect(after.updatedAt).toBe(before.updatedAt);
  expect(await updatesOf(alpha.client, alpha.todo.id)).toEqual([]);
});

test("turning a waiting item into a note clears the wait in the same write", async () => {
  const alpha = await productBot("Xeno");
  await call(alpha.client, "update_item", {
    item: alpha.todo.key,
    waiting_on: "Justin",
    ask: "Pick a region",
  });
  const note = await call(alpha.client, "update_item", {
    item: alpha.todo.key,
    type: "note",
    full: true,
  });
  expect(note.type).toBe("note");
  expect(waitOf(note).waitingOn).toBeNull();
  expect(waitOf(note).ask).toBeNull();
});

test.each(["done", "canceled"])(
  "moving to %s clears the wait in the same write, credited to the bot that moved it",
  async (status) => {
    const owner = await productBot(`Closer ${status}`);
    const filer = createBot(db, `Filer ${status}`);
    const filerClient = await connect(filer.key);
    const filed = await call(filerClient, "file_issue", {
      product: owner.product.key,
      title: "the bucket",
    });
    await call(owner.client, "update_item", {
      item: filed.key,
      status: "open",
      assignee: owner.actor.displayName,
    });
    const set = await call(owner.client, "update_item", {
      item: filed.key,
      waiting_on: "Justin",
      ask: "Pick a region",
      full: true,
    });
    // the filer cancels its own issue; the owner finishes it
    const closer = status === "canceled" ? filer.actor : owner.actor;
    const closed = await call(
      status === "canceled" ? filerClient : owner.client,
      "update_item",
      { item: filed.key, status, full: true },
    );
    expect(waitOf(closed)).toEqual({
      waitingOn: null,
      ask: null,
      waitingSince: null,
      waitingSetBy: null,
    });
    const events = await updatesOf(owner.client, filed.id);
    expect(events.at(-1)).toMatchObject({
      actorId: closer.id,
      payload: {
        status: { from: "open", to: status },
        waitingOn: { from: "Justin", to: null },
        ask: { from: "Pick a region", to: null },
        waitingSince: { from: set.waitingSince, to: null },
      },
    });
  },
);

test("a key that may not edit the item is refused a wait, as any other change, and the item stays as it was", async () => {
  const owner = await productBot("Yara");
  const readOnly = await connect(
    createBot(db, "Zed", { scope: { actions: ["read"] } }).key,
  );
  const refusal = await callError(readOnly, "update_item", {
    item: owner.todo.key,
    waiting_on: "Justin",
    ask: "Pick a region",
  });
  expect(refusal).toMatch(/^forbidden/);
  expect(refusal).toBe(
    await callError(readOnly, "update_item", {
      item: owner.todo.key,
      title: "renamed",
    }),
  );
  expect(
    (await call(owner.client, "get_item", { item: owner.todo.key })).waitingOn,
  ).toBeNull();
});

test("list_items with waiting_on and no product lists every item waiting on that name across products, matched ignoring case", async () => {
  const lister = await connect(createBot(db, "Lister").key);
  const one = await productBot("Ona");
  const two = await productBot("Tuo");
  const other = await call(two.client, "add_todo", { title: "other" });
  await call(one.client, "update_item", {
    item: one.todo.key,
    waiting_on: "Kestrel",
    ask: "Pick a region",
  });
  await call(two.client, "update_item", {
    item: two.todo.key,
    waiting_on: "kESTREL",
    ask: "Sign the contract",
  });
  await call(two.client, "update_item", {
    item: other.key,
    waiting_on: "Kestrels",
    ask: "Not this one",
  });
  const page = await call(lister, "list_items", {
    waiting_on: " KESTREL ",
    full: true,
  });
  expect(
    page.items.map((i: Body) => [i.key, i.waitingOn, i.ask, i.product]),
  ).toEqual([
    [two.todo.key, "kESTREL", "Sign the contract", two.product.key],
    [one.todo.key, "Kestrel", "Pick a region", one.product.key],
  ]);
  expect(page.items[0].waitingSince).toMatch(iso);
});

test("list_items with waiting_on ignores the case of A-Z only: zed finds Zed, émile does not find Émile", async () => {
  const alpha = await productBot("Folder");
  const other = await call(alpha.client, "add_todo", { title: "accented" });
  await call(alpha.client, "update_item", {
    item: alpha.todo.key,
    waiting_on: "Zed",
    ask: "Plain",
  });
  await call(alpha.client, "update_item", {
    item: other.key,
    waiting_on: "Émile",
    ask: "Accented",
  });
  const keysFor = async (name: string) =>
    (await call(alpha.client, "list_items", { waiting_on: name })).items.map(
      (i: Body) => i.key,
    );
  expect(await keysFor("zED")).toEqual([alpha.todo.key]);
  expect(await keysFor("Émile")).toEqual([other.key]);
  expect(await keysFor("émile")).toEqual([]);
});

test("a client that knows only tools/list sets a wait, finds it by name and clears it, each on the first try", async () => {
  const alpha = await productBot("Novice");
  const { tools } = await alpha.client.listTools();
  const toolNamed = (name: string) => {
    const found = tools.find((t) => t.name === name);
    if (!found) throw new Error(`no tool ${name}`);
    return {
      description: found.description ?? "",
      args: Object.keys(found.inputSchema.properties ?? {}),
    };
  };
  const update = toolNamed("update_item");
  const list = toolNamed("list_items");
  // the arguments the schemas advertise, named in the descriptions with how to use them
  expect(update.args).toEqual(
    expect.arrayContaining(["item", "waiting_on", "ask"]),
  );
  expect(list.args).toContain("waiting_on");
  for (const { description } of [update, list]) {
    expect(description).toContain("Set both with update_item");
    expect(description).toContain("waiting_on null, sent alone, clears both");
    expect(description).toContain(
      "list_items with waiting_on lists every item",
    );
    // NOCASE folds A-Z only: "Émile" and "émile" are two names
    expect(description).toContain("matched ignoring the case of A-Z");
  }
  expect(list.description).toMatch(/Each row is short:[^.]*waitingOn, ask/);
  // only the names asserted above
  const set = await call(alpha.client, "update_item", {
    item: alpha.todo.key,
    waiting_on: "Justin",
    ask: "Approve the launch post",
  });
  expect([set.waitingOn, set.ask]).toEqual([
    "Justin",
    "Approve the launch post",
  ]);
  const found = await call(alpha.client, "list_items", {
    waiting_on: "justin",
  });
  expect(found.items.map((i: Body) => i.key)).toContain(alpha.todo.key);
  const cleared = await call(alpha.client, "update_item", {
    item: alpha.todo.key,
    waiting_on: null,
  });
  expect([cleared.waitingOn, cleared.ask]).toEqual([null, null]);
});

const choicesOf = async (
  client: Awaited<ReturnType<typeof connect>>,
  key: string,
) => (await call(client, "get_item", { item: key })).choices;

test("an ask offers its choices wherever the item is read, until the next ask replaces them", async () => {
  const alpha = await productBot("Xan");
  const item = alpha.todo.key;
  const asked = await call(alpha.client, "update_item", {
    item,
    waiting_on: "Justin",
    ask: "Pick a region",
    choices: [" Frankfurt ", "Virginia"],
  });
  expect(asked.choices).toEqual(["Frankfurt", "Virginia"]);
  expect(await choicesOf(alpha.client, item)).toEqual([
    "Frankfurt",
    "Virginia",
  ]);
  for (const full of [undefined, true]) {
    const listed = await call(alpha.client, "list_items", {
      product: alpha.product.key,
      waiting_on: "Justin",
      full,
    });
    expect(listed.items.map((i: Body) => i.choices)).toEqual([
      ["Frankfurt", "Virginia"],
    ]);
  }

  await call(alpha.client, "update_item", {
    item,
    ask: "Pick a region",
    choices: ["Paris", "Virginia"],
  });
  expect(await choicesOf(alpha.client, item)).toEqual(["Paris", "Virginia"]);

  await call(alpha.client, "update_item", { item, ask: "Which region?" });
  expect(await choicesOf(alpha.client, item)).toBeNull();
  const updates = await updatesOf(alpha.client, alpha.todo.id);
  expect(updates.map((e: Body) => e.payload.choices)).toEqual([
    { from: null, to: ["Frankfurt", "Virginia"] },
    { from: ["Frankfurt", "Virginia"], to: ["Paris", "Virginia"] },
    { from: ["Paris", "Virginia"], to: null },
  ]);
});

test.each([
  ["an ask alone", { ask: "Merge today?" }, "Merge today?"],
  ["waiting_on null", { waiting_on: null }, null],
])(
  "the short confirmation of %s shows the choices it dropped as null",
  async (name, change, ask) => {
    const alpha = await productBot(`Short ${name}`);
    const item = alpha.todo.key;
    await call(alpha.client, "update_item", {
      item,
      waiting_on: "Justin",
      ask: "Merge it?",
      choices: ["Merge", "Hold"],
    });
    expect(
      await call(alpha.client, "update_item", { item, ...change }),
    ).toMatchObject({ ask, choices: null });
  },
);

test.each([
  ["waiting_on null", { waiting_on: null }],
  ["done", { status: "done" }],
])("%s clears the choices with the ask", async (name, change) => {
  const alpha = await productBot(`Yara ${name}`);
  const item = alpha.todo.key;
  await call(alpha.client, "update_item", {
    item,
    waiting_on: "Justin",
    ask: "Merge it?",
    choices: ["Merge", "Hold"],
  });
  await call(alpha.client, "update_item", { item, ...change });
  expect(await call(alpha.client, "get_item", { item })).toMatchObject({
    ...noWait,
    choices: null,
  });
});

test.each([
  ["one choice", ["Yes"]],
  ["five choices", ["1", "2", "3", "4", "5"]],
  ["a choice over 40 characters", ["Yes", "x".repeat(41)]],
  ["a blank choice", ["Yes", "  "]],
  ["the same choice twice, in another case", ["Yes", " yes"]],
])(
  "an ask with %s is refused and the item doesn't wait",
  async (name, choices) => {
    const alpha = await productBot(`Zeno ${name.slice(0, 30)}`);
    const item = alpha.todo.key;
    expect(
      await callError(alpha.client, "update_item", {
        item,
        waiting_on: "Justin",
        ask: "Merge it?",
        choices,
      }),
    ).toMatch(/choice/);
    expect(await call(alpha.client, "get_item", { item })).toMatchObject({
      ...noWait,
      choices: null,
    });
  },
);

test("choices of exactly 40 characters are kept, and choices without an ask are refused", async () => {
  const alpha = await productBot("Abel");
  const item = alpha.todo.key;
  // outside the basic plane: 40 characters, 80 UTF-16 units
  const longest = ["\u{1F600}".repeat(40), "Hold"];
  const asked = await call(alpha.client, "update_item", {
    item,
    waiting_on: "Justin",
    ask: "Merge it?",
    choices: longest,
  });
  expect(asked.choices).toEqual(longest);
  expect(
    await callError(alpha.client, "update_item", {
      item,
      choices: ["Merge", "Hold"],
    }),
  ).toBe(
    "validation_failed: choices belong to an ask, so send ask with them: on an item already waiting, that replaces its ask and choices; on any other, send waiting_on too",
  );
  expect(await choicesOf(alpha.client, item)).toEqual(longest);
});
