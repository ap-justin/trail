import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { migrate, openDatabase } from "../db/client.js";
import { createEventBus } from "../events/bus.js";
import { projectKey, testPullRequests, testWebhooks } from "../test-app.js";
import { ForbiddenActionError, ValidationError } from "./errors.js";
import { createService, type SearchQuery } from "./index.js";
import { authenticateKey, createBot, type KeyScopeInput } from "./keys.js";
import { setProductOwner } from "./product-admin.js";

const dir = mkdtempSync(join(tmpdir(), "trail-search-"));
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
const writer = createBot(db, "writer").actor;

function keyed(name: string, scope: KeyScopeInput) {
  const actor = authenticateKey(db, createBot(db, name, { scope }).key);
  if (!actor) throw new Error("minted key did not authenticate");
  return actor;
}

let products = 0;
/** A product of its own, so a test's words meet no other test's items. */
function newProduct() {
  const key = `P${String(++products).padStart(2, "0")}`;
  service.createProduct(admin, { key, name: `Product ${key}` });
  return key;
}
const todo = (product: string, title: string, description?: string) =>
  service.addTodo(admin, { product, title, description }).key;
const note = (product: string, title: string, description?: string) =>
  service.addNote(admin, { product, title, description }).key;
const say = (issueId: string, body: string, actor = admin) =>
  service.addComment(actor, { issueId, body });
const search = (query: string, rest: Partial<SearchQuery> = {}, as = admin) =>
  service.search(as, { query, ...rest });
const keys = (...args: Parameters<typeof search>) =>
  search(...args).items.map((i) => i.key);

test("a decision held only in a comment is found, with the passage, its author and its date", () => {
  const product = newProduct();
  const item = todo(product, "Tell people in chat");
  const posted = say(
    item,
    "Decided against mirroring threads: a two-way chat sync doubles every reply.",
    writer,
  );
  expect(search("chat sync", { product }).items).toEqual([
    {
      key: item,
      title: "Tell people in chat",
      type: "todo",
      status: "open",
      passages: [
        {
          part: "comment",
          quote:
            "Decided against mirroring threads: a two-way chat sync doubles every reply.",
          by: "writer",
          at: posted.createdAt,
          commentId: posted.id,
        },
      ],
    },
  ]);
});

test("titles, descriptions, results, comments and notes are searched, finished and archived items too", () => {
  const product = newProduct();
  const titled = todo(product, "Walrus title");
  const described = todo(product, "one", "a walrus in the description");
  const ended = todo(product, "two");
  service.updateItem(admin, ended, {
    status: "done",
    result: "walrus shipped",
  });
  const commented = todo(product, "three");
  say(commented, "walrus said");
  const archived = note(product, "Old walrus");
  service.updateItem(admin, archived, { status: "archived" });
  expect(keys("walrus", { product }).sort()).toEqual(
    [titled, described, ended, commented, archived].sort(),
  );
});

test("words match in any order, apart, across an item's texts and with other endings", () => {
  const product = newProduct();
  const item = todo(product, "Weekly payouts", "Paid by bank transfer.");
  say(item, "The schedule moved to Friday.");
  for (const query of ["transfer payout", "friday payouts", "schedules bank"]) {
    expect(keys(query, { product }), query).toEqual([item]);
  }
});

test("a word found nowhere is taken as the start of one, and a number never", () => {
  const product = newProduct();
  const item = note(product, `Authentication after ${product}-120`);
  expect(keys("authen", { product })).toEqual([item]);
  expect(keys(`${product}-12`, { product })).toEqual([]);
});

test("a question is searched by its telling words alone", () => {
  const product = newProduct();
  const item = note(product, "The webhook's retry policy");
  todo(product, "Paint for the door");
  expect(keys("What is the webhook for?", { product })).toEqual([item]);
  expect(keys("the 'webhook's' policy", { product })).toEqual([item]);
});

test("items with every word come first, and those with fewer than half of them not at all", () => {
  const product = newProduct();
  const half = todo(product, "zebra crossing");
  // in a comment, where they count for less than half's one word in a title
  const all = todo(product, "one");
  say(all, "zebra near a yellow river");
  todo(product, "river");
  expect(keys("zebra yellow river", { product })).toEqual([all]);
  expect(keys("zebra yellow", { product })).toEqual([all, half]);
});

test("words side by side rank above the same words apart, and a title above a comment", () => {
  const product = newProduct();
  const together = todo(product, "one", "we use a message queue here");
  // shorter, so by its words alone it would come first
  todo(product, "two", "queue each message");
  expect(keys("message queue", { product })[0]).toBe(together);
  const titled = todo(product, "lighthouse");
  const said = todo(product, "three");
  say(said, "lighthouse");
  expect(keys("lighthouse", { product })).toEqual([titled, said]);
});

test("a second passage is quoted when it holds words the first lacks", () => {
  const product = newProduct();
  const item = todo(product, "one", "the harbour plan");
  say(item, "the lantern budget");
  const [hit] = search("harbour lantern", { product }).items;
  expect(hit?.passages.map((p) => p.part).sort()).toEqual([
    "comment",
    "description",
  ]);
});

test("a long text is quoted around the match, cut to a passage", () => {
  const product = newProduct();
  const filler = "lorem ipsum dolor ".repeat(400);
  todo(product, "one", `${filler} the narwhal clause ${filler}`);
  const quote = search("narwhal", { product }).items[0]?.passages[0]?.quote;
  expect(quote).toContain("the narwhal clause");
  expect(quote?.length).toBeLessThanOrEqual(400);
});

test("an item named by its key comes first, with the start of its text", () => {
  const product = newProduct();
  const named = todo(product, "one", "what it says");
  const mentions = todo(product, "two", `see ${named}`);
  const { items } = search(named.toLowerCase(), { product });
  expect(items.map((i) => i.key)).toEqual([named, mentions]);
  expect(items[0]?.passages[0]?.quote).toBe("what it says");
});

test("an edit is found at once and the old words no longer, credited to whoever made it", () => {
  const product = newProduct();
  const item = note(product, "one", "the cobalt plan");
  setProductOwner(db, product, "writer");
  service.updateItem(writer, item, { description: "the crimson plan" });
  expect(keys("cobalt", { product })).toEqual([]);
  const [hit] = search("crimson", { product }).items;
  expect(hit?.passages[0]).toMatchObject({ part: "description", by: "writer" });
  service.updateItem(writer, item, { description: "" });
  expect(keys("crimson", { product })).toEqual([]);
});

test("an imported item keeps its authors, and a comment a second import changes is found by its new words only", () => {
  const product = projectKey();
  const run = (body: string) =>
    service.importProject(admin, {
      externalRef: "search",
      key: product,
      name: "Imported",
      issues: [
        {
          externalRef: "search-1",
          title: "sienna",
          status: "Todo",
          createdAt: "2026-01-02T03:04:05.000Z",
          sourceAuthor: "Sam",
          comments: [
            {
              externalRef: "search-1-1",
              body,
              createdAt: "2026-01-03T00:00:00.000Z",
              sourceAuthor: "Kim",
            },
          ],
        },
      ],
    });
  run("ochre");
  run("umber");
  expect(keys("ochre", { product })).toEqual([]);
  const passage = (query: string) =>
    search(query, { product }).items[0]?.passages[0];
  expect(passage("umber")).toMatchObject({
    by: "Kim",
    at: new Date("2026-01-03T00:00:00.000Z"),
  });
  expect(passage("sienna")).toMatchObject({ part: "title", by: "Sam" });
});

test("a result cleared by a reopen is no longer found", () => {
  const product = newProduct();
  const item = todo(product, "one");
  service.updateItem(admin, item, { status: "done", result: "saffron" });
  expect(keys("saffron", { product })).toEqual([item]);
  service.updateItem(admin, item, { status: "open" });
  expect(keys("saffron", { product })).toEqual([]);
});

test("type, project, since and until narrow a search", () => {
  const product = newProduct();
  const work = todo(product, "pelican work");
  const record = note(product, "pelican record", "a pelican today");
  expect(keys("pelican", { product, type: "note" })).toEqual([record]);
  expect(keys(work, { product, type: "note" })).toEqual([]);
  const slug = "pelicans";
  service.createProject(admin, { name: slug, slug, products: [product] });
  service.addToProject(admin, slug, [work]);
  expect(keys("pelican", { project: slug })).toEqual([work]);

  const { id } = say(record, "a pelican, long ago");
  db.$client
    .prepare("update search_doc set written_at = 1000 where comment_id = ?")
    .run(id);
  const old = search("pelican", { until: "1970-01-02T00:00:00Z" });
  expect(old.items.map((i) => [i.key, i.passages[0]?.commentId])).toEqual([
    [record, id],
  ]);
  expect(
    keys("pelican", { product, since: "1970-01-02T00:00:00Z" }).sort(),
  ).toEqual([work, record].sort());
  expect(keys("pelican", { product, since: "2100-01-01T00:00:00Z" })).toEqual(
    [],
  );
});

test("pages hold every hit once, and a cursor goes back only with its own search", () => {
  const product = newProduct();
  const made = [1, 2, 3, 4, 5].map((n) => todo(product, `otter ${n}`));
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const page = search("otter", { product, limit: 2, cursor });
    expect(page.total).toBe(5);
    seen.push(...page.items.map((i) => i.key));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  expect(seen.sort()).toEqual(made.sort());
  const { nextCursor } = search("otter", { product, limit: 2 });
  expect(() =>
    search("otters", { product, limit: 2, cursor: nextCursor ?? "" }),
  ).toThrow(ValidationError);
});

test("text that means something to FTS5 is searched as words, and a query without a word is refused", () => {
  const product = newProduct();
  const item = todo(product, 'NEAR(update_item) AND "quoted" -x* body:y');
  for (const query of ['"quoted', "NEAR(", "update_item)", "body:y", "-x*"]) {
    expect(keys(query, { product }), query).toEqual([item]);
  }
  expect(() => search(' "* — ')).toThrow(ValidationError);
});

test("a key without the read action searches nothing", () => {
  const actor = keyed("filer", { actions: ["issues"] });
  expect(() => search("anything", {}, actor)).toThrow(ForbiddenActionError);
});

describe("a search shows a limited key nothing of an item it can't open", () => {
  const mine = newProduct();
  const other = newProduct();
  const slug = "shared-search";
  service.createProject(admin, { name: slug, slug, products: [mine, other] });
  const own = todo(mine, "basalt in mine");
  const shared = todo(other, "basalt shared");
  const hidden = todo(other, "basalt hidden", "obsidian");
  say(hidden, "basalt gypsum");
  service.addToProject(admin, slug, [shared]);

  test.each([
    ["to a project", { projects: [slug] }, [shared]],
    // it reads the shared item only because the project draws from its product
    ["to a product, through a project", { products: [mine] }, [own, shared]],
  ])("limited %s", (name, scope, reached) => {
    const actor = keyed(`key ${name}`, scope);
    const found = search("basalt", {}, actor);
    expect(found.items.map((i) => i.key).sort()).toEqual([...reached].sort());
    expect(found.total).toBe(reached.length);
    for (const { title, passages } of found.items) {
      expect(passages.map((p) => p.quote)).toEqual([title]);
    }
    for (const query of ["obsidian", "gypsum", "obsid", hidden]) {
      expect(search(query, {}, actor), query).toEqual({
        items: [],
        nextCursor: null,
        total: 0,
      });
    }
  });

  test("and the order of its own items doesn't change with the words hidden ones hold", () => {
    const actor = keyed("order", { products: [mine] });
    todo(mine, "quartz");
    todo(mine, "feldspar");
    const order = () => keys("quartz feldspar", {}, actor);
    const before = order();
    expect(before).toHaveLength(2);
    // by FTS5's own ranking, a word more texts hold counts for less
    const first = service.getItem(admin, before[0] as string).title;
    for (let n = 0; n < 20; n++) todo(other, `${first} ${n}`);
    expect(order()).toEqual(before);
  });
});
