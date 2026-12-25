import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { migrate, openDatabase } from "../db/client.js";
import { createEventBus } from "../events/bus.js";
import { testPullRequests, testWebhooks } from "../test-app.js";
import {
  ConflictError,
  ForbiddenActionError,
  ForbiddenError,
  IdempotencyKeyReusedError,
  ValidationError,
} from "./errors.js";
import { createService, type DecisionInput } from "./index.js";
import { authenticateKey, createBot, type KeyScopeInput } from "./keys.js";
import { setProductOwner } from "./product-admin.js";

const dir = mkdtempSync(join(tmpdir(), "trail-decisions-"));
const db = openDatabase(join(dir, "trail.db"));
migrate(db);
afterAll(() => {
  db.$client.close();
  rmSync(dir, { recursive: true, force: true });
});

const service = createService({
  db,
  bus: createEventBus(),
  webhooks: testWebhooks,
  pullRequests: testPullRequests(db),
});
const admin = createBot(db, "admin").actor;
const other = createBot(db, "other").actor;

function keyed(name: string, scope: KeyScopeInput) {
  const actor = authenticateKey(db, createBot(db, name, { scope }).key);
  if (!actor) throw new Error("minted key did not authenticate");
  return actor;
}

let products = 0;
function newProduct() {
  const key = `D${String(++products).padStart(2, "0")}`;
  service.createProduct(admin, { key, name: `Product ${key}` });
  return key;
}
const todo = (product: string, title: string) =>
  service.addTodo(admin, { product, title }).key;
const note = (product: string, title: string, description?: string) =>
  service.addNote(admin, { product, title, description }).key;
const record = (
  input: Partial<DecisionInput> & Pick<DecisionInput, "decision">,
  as = admin,
) =>
  service.recordDecision(as, { reason: "because", decidedBy: "Sam", ...input });
const search = (query: string, product?: string, as = admin) =>
  service.search(as, { query, product }).items;

test("a decision is a note that says what, why, who, when and what it applies to", () => {
  const product = newProduct();
  const work = todo(product, "Export the ledger");
  const { key } = record({
    product,
    decision: "Exports are CSV files",
    reason: "A live feed needs a server we don't run.",
    decidedAt: "2026-03-01T09:00:00Z",
    about: [work],
  });
  expect(service.getItem(admin, key)).toMatchObject({
    type: "note",
    status: "current",
    title: "Exports are CSV files",
    description: "A live feed needs a server we don't run.",
    about: [{ key: work }],
    decision: {
      decidedBy: "Sam",
      decidedAt: new Date("2026-03-01T09:00:00Z"),
      source: null,
      replaces: [],
    },
  });
});

test("a comment that holds the decision gives its author, date, item and product", () => {
  const product = newProduct();
  const asked = todo(product, "Pick a region");
  const answer = service.addComment(other, { issueId: asked, body: "Oslo" });
  const { key } = service.recordDecision(admin, {
    decision: "Host in Oslo",
    reason: "Closest to the readers.",
    comment: answer.id,
  });
  expect(service.getItem(admin, key)).toMatchObject({
    productKey: product,
    about: [{ key: asked }],
    decision: {
      decidedBy: "other",
      decidedAt: answer.createdAt,
      source: { item: asked, commentId: answer.id },
    },
  });
  // someone who passes on another person's answer names them
  const relayed = record({
    decision: "Back up to Bergen",
    comment: answer.id,
    decidedAt: "2026-03-01T09:00:00Z",
  });
  expect(relayed.decision).toMatchObject({
    decidedBy: "Sam",
    decidedAt: new Date("2026-03-01T09:00:00Z"),
  });
});

test("an imported comment gives its own author as the decider", () => {
  const product = "DIM";
  service.importProject(admin, {
    externalRef: "decisions",
    key: product,
    name: "Imported",
    issues: [
      {
        externalRef: "decisions-1",
        title: "Pick a port",
        status: "Todo",
        createdAt: "2026-01-02T03:04:05.000Z",
        comments: [
          {
            externalRef: "decisions-1-1",
            body: "Bergen",
            createdAt: "2026-01-03T00:00:00.000Z",
            sourceAuthor: "Kim",
          },
        ],
      },
    ],
  });
  const asked = service.listItems(admin, { product }).items[0]?.key ?? "";
  const answer = service.listComments(admin, asked).items[0]?.id;
  const { decision } = record({
    decision: "Sail from Bergen",
    decidedBy: undefined,
    comment: answer,
  });
  expect(decision?.decidedBy).toBe("Kim");
});

test.each([
  ["words", { decision: "  " }, /^decision must not be empty/],
  ["a reason", { reason: "  " }, /reason is blank/],
  ["a decider", { decidedBy: undefined }, /decided_by is missing/],
  ["a product", { product: undefined }, /needs product/],
  ["a past date", { decidedAt: "2999-01-01T00:00:00Z" }, /in the future/],
  ["a comment that exists", { comment: "nope" }, /comment names nope/],
])("a decision without %s is refused and saves nothing", (_, input, reason) => {
  const product = newProduct();
  const attempt = () => record({ product, decision: "Do it", ...input });
  expect(attempt).toThrow(ValidationError);
  expect(attempt).toThrow(reason);
  expect(service.listItems(admin, { product, type: "note" }).items).toEqual([]);
});

test("a search for the topic gives the decision in force first, with what it replaced, and the old one stays readable", () => {
  const product = newProduct();
  const old = note(product, "Hosting shape: one database per customer");
  const middle = record({
    product,
    decision: "Every customer shares a database",
    replaces: [old],
  }).key;
  const asked = todo(product, "Hosting: pick a database for a customer");
  const current = record({
    product,
    decision: "Move to regional clusters",
    reason: "Latency.",
    replaces: [middle],
  }).key;
  const hits = search("hosting database customer", product);
  expect(hits.map((h) => h.key)).toEqual([current, asked]);
  expect(hits[0]).toMatchObject({
    decision: { decidedBy: "Sam", replaces: [{ key: middle }] },
    passages: [{ part: "description", quote: "Latency." }],
  });
  expect(service.getItem(admin, old)).toMatchObject({
    status: "archived",
    replacedBy: { key: middle },
  });
  // asked for by its key, the old one is still what was asked for
  expect(search(old, product)[0]).toMatchObject({
    key: old,
    replacedBy: { key: middle },
  });
});

test("a decision in force ranks above other work with the same words", () => {
  const product = newProduct();
  const made = record({ product, decision: "Retry webhooks three times" }).key;
  const work = todo(product, "Retry webhooks");
  expect(search("retry webhooks", product)[0]?.key).toBe(made);
  service.updateItem(admin, made, { status: "archived" });
  expect(search("retry webhooks", product)[0]?.key).toBe(work);
});

test("a similar current note is listed and nothing saved, until it is replaced or let stand", () => {
  const product = newProduct();
  const plain = note(product, "Invoices use the euro");
  const made = record({
    product,
    decision: "Money is stored in cents",
    reason: "Invoices in the euro must add up when they are used.",
    separate: true,
  }).key;
  const old = note(product, "Invoices use the euro");
  service.updateItem(admin, old, { status: "archived" });
  const unlike = [
    old,
    note(product, "Unrelated", "we use invoices and the euro, in passing"),
    note(newProduct(), "Invoices use the euro"),
  ];
  const attempt = () =>
    record({ product, decision: "Invoices use the dollar, not the euro" });
  expect(attempt).toThrow(ConflictError);
  expect(attempt).toThrow(
    `${plain} "Invoices use the euro"; ${made} "Money is stored in cents" (decided by Sam on `,
  );
  for (const key of unlike) expect(attempt).not.toThrow(`${key} `);
  // with one of the two replaced, the other still refuses it
  expect(() =>
    record({
      product,
      decision: "Invoices use the dollar, not the euro",
      replaces: [plain],
    }),
  ).toThrow(made);
  const saved = record({
    product,
    decision: "Invoices use the dollar, not the euro",
    replaces: [plain],
    separate: true,
  });
  expect(saved.decision?.replaces.map((r) => r.key)).toEqual([plain]);
  expect(service.getItem(admin, made).status).toBe("current");
});

test("more similar notes than a refusal lists are counted, and still asked about once those are replaced", () => {
  const product = newProduct();
  const notes = Array.from({ length: 7 }, (_, i) =>
    note(product, `Gulls nest on pier ${i}`),
  );
  const refusal = (replaces?: string[]) => {
    try {
      record({ product, decision: "Gulls nest on no pier", replaces });
    } catch (error) {
      return (error as Error).message;
    }
    return "saved";
  };
  const first = refusal();
  expect(first).toContain("(the nearest 5 of 7)");
  const listed = notes.filter((key) => first.includes(`${key} `));
  expect(listed).toHaveLength(5);
  const second = refusal(listed);
  for (const key of notes.filter((n) => !listed.includes(n))) {
    expect(second).toContain(key);
  }
});

test("only a current note its editor names is replaced", () => {
  const product = newProduct();
  setProductOwner(db, product, "admin");
  const theirs = note(product, "Colours are fixed");
  const replacing = (key: string, as = admin) =>
    record({ product, decision: "Walls", replaces: [key] }, as);
  expect(() => replacing(theirs, other)).toThrow(ForbiddenError);
  expect(service.getItem(admin, theirs).status).toBe("current");
  expect(() => replacing(todo(product, "Paint"))).toThrow(
    /replaces notes only/,
  );
  const by = replacing(theirs).key;
  expect(() => replacing(theirs)).toThrow(`replaced by ${by}`);
});

test("a replaced note put back in force is found as itself again", () => {
  const product = newProduct();
  const old = note(product, "Badgers dig at night");
  const made = record({ product, decision: "Moles", replaces: [old] }).key;
  expect(
    service
      .listActivity(admin, { product })
      .items.filter((e) => e.action === "issue.updated"),
  ).toMatchObject([
    {
      actorId: admin.id,
      payload: { status: { from: "current", to: "archived" } },
    },
  ]);
  service.updateItem(admin, old, { title: "Badgers dig by night" });
  expect(service.getItem(admin, old).replacedBy?.key).toBe(made);
  service.updateItem(admin, old, { status: "current" });
  expect(service.getItem(admin, old).replacedBy).toBeUndefined();
  expect(service.getItem(admin, made).decision?.replaces).toEqual([]);
  expect(search("badgers", product).map((h) => h.key)).toEqual([old]);
});

test("a decision stays a note and keeps a reason", () => {
  const product = newProduct();
  setProductOwner(db, product, "admin");
  const { key } = record({ product, decision: "Stay" });
  expect(() => service.updateItem(admin, key, { type: "todo" })).toThrow(
    /stays a note/,
  );
  expect(() => service.updateItem(admin, key, { description: " " })).toThrow(
    /reason/,
  );
  service.updateItem(admin, key, { description: "better said" });
  expect(service.getItem(admin, key).description).toBe("better said");
});

test("a retry with the same idempotency key saves one decision", () => {
  const product = newProduct();
  const old = note(product, "Lanterns");
  const send = (decidedBy = "Sam") =>
    service.recordDecision(
      admin,
      {
        product,
        decision: "Lamps",
        reason: "b",
        decidedBy,
        replaces: [old],
      },
      { idempotencyKey: "one-decision" },
    );
  const first = send();
  expect(send()).toEqual(first);
  expect(() => send("Kim")).toThrow(IdempotencyKeyReusedError);
});

test.each(["read", "issues"] as const)(
  "a key with only the %s action records none",
  (action) => {
    const product = newProduct();
    const actor = keyed(`only ${action}`, {
      products: [product],
      actions: [action],
    });
    expect(() => record({ product, decision: "Blind" }, actor)).toThrow(
      ForbiddenActionError,
    );
  },
);

describe("a limited key learns nothing of an item it can't open", () => {
  const mine = newProduct();
  const hidden = newProduct();
  const slug = "shared-decisions";
  const drawing = newProduct();
  service.createProject(admin, {
    name: slug,
    slug,
    products: [mine, hidden, drawing],
  });
  const secret = todo(hidden, "Secret work");
  const heard = service.addComment(admin, { issueId: secret, body: "yes" });
  const secretNote = note(hidden, "Granite in the hall");
  const oldMine = note(mine, "Granite in the yard");
  const made = record({
    product: mine,
    decision: "Marble everywhere",
    decidedBy: undefined,
    comment: heard.id,
    replaces: [secretNote, oldMine],
  }).key;
  const replacedByHidden = note(mine, "Slate on the roof");
  record({
    product: hidden,
    decision: "Thatch",
    replaces: [replacedByHidden],
  });
  service.addToProject(admin, slug, [made, oldMine, replacedByHidden]);

  test.each([
    ["to a product", { products: [mine] }],
    ["to a project", { projects: [slug] }],
    ["to another product, through a project", { products: [drawing] }],
  ])("limited %s", (name, scope) => {
    const actor = keyed(`reader ${name}`, scope);
    expect(service.getItem(actor, made).decision).toEqual({
      decidedBy: "admin",
      decidedAt: heard.createdAt,
      source: null,
      replaces: [
        {
          key: oldMine,
          title: "Granite in the yard",
          type: "note",
          status: "archived",
        },
      ],
    });
    expect(service.getItem(actor, replacedByHidden).replacedBy).toBeUndefined();
    // the hidden decision doesn't stand in for the note it replaced
    expect(search("slate roof", undefined, actor)).toEqual([
      expect.objectContaining({ key: replacedByHidden }),
    ]);
    expect(search("slate roof", undefined, actor)[0]).not.toHaveProperty(
      "replacedBy",
    );
    expect(search("marble", undefined, actor)[0]?.decision?.replaces).toEqual([
      expect.objectContaining({ key: oldMine }),
    ]);
  });

  test("a note read only through a project is not replaced, even for its product's own bot", () => {
    const actor = keyed("drawing only", { products: [drawing] });
    setProductOwner(db, mine, "drawing only");
    expect(() =>
      record({ product: drawing, decision: "Cork", replaces: [made] }, actor),
    ).toThrow(/visible to this key only through/);
  });

  test("recording one, it is told of no similar note, comment or replacement it can't open", () => {
    const drawn = newProduct();
    const own = "own-decisions";
    service.createProject(admin, { name: own, slug: own, products: [drawn] });
    note(drawn, "Copper gutters");
    const actor = keyed("project recorder", { projects: [own] });
    const input = { project: own, reason: "r", decidedBy: "Sam" };
    // the product holds a similar note outside the project
    expect(
      service.recordDecision(actor, { ...input, decision: "Copper gutters" })
        .status,
    ).toBe("current");
    const refusal = (more: Partial<DecisionInput>) => {
      try {
        service.recordDecision(actor, { ...input, decision: "Tin", ...more });
      } catch (error) {
        return (error as Error).message;
      }
      return "saved";
    };
    expect(refusal({ comment: heard.id })).toBe(
      refusal({ comment: "nope" }).replaceAll("nope", heard.id),
    );
    expect(refusal({ replaces: [secretNote] })).toBe(
      refusal({ replaces: ["D01-999"] }).replaceAll("D01-999", secretNote),
    );
  });
});
