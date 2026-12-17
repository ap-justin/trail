import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { type Db, migrate, openDatabase } from "./client.js";

const shipped = fileURLToPath(new URL("./migrations", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "trail-0026-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// the shipped migrations up to `last`
function through(last: number): string {
  const folder = join(dir, `migrations-${last}`);
  cpSync(shipped, folder, { recursive: true });
  const journalPath = join(folder, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  journal.entries = journal.entries.filter(
    (e: { idx: number }) => e.idx <= last,
  );
  writeFileSync(journalPath, JSON.stringify(journal));
  return folder;
}

const rows = (db: Db, sql: string, ...params: unknown[]) =>
  db.$client.prepare(sql).all(...params);

const errorCode = (write: () => unknown) => {
  try {
    write();
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return "no error";
};

let db: Db;
const before: Record<string, unknown[]> = {};

// a database as it stood at 0025: an activity webhook, an inbox webhook, and rows hanging from
// them, so any rebuild or data loss shows up immediately
beforeAll(() => {
  db = openDatabase(join(dir, "own-events.db"));
  migrate(db, through(25));
  db.$client.exec(`
    insert into actor (id, kind, display_name, created_at) values ('alpha', 'bot', 'alpha', 0);
    insert into product (id, key, name, created_by, created_at, updated_at) values ('p1', 'ATL', 'atlas', 'alpha', 0, 0);
    insert into project (id, slug, name, lead_id, created_by, created_at, updated_at) values ('proj1', 'launch', 'Launch', 'alpha', 'alpha', 0, 0);
    insert into activity_event (id, seq, actor_id, subject_type, subject_id, product_id, action, payload, created_at)
      values ('e1', 1, 'alpha', 'product', 'p1', 'p1', 'product.created', '{}', 1);
    insert into webhook_subscription (id, actor_id, url, kind, secret_cipher, created_at, updated_at) values
      ('s-act', 'alpha', 'https://alpha.example.com/act', 'activity', 'sealed', 1, 2),
      ('s-in', 'alpha', 'https://alpha.example.com/in', 'inbox', 'sealed', 3, 4);
    insert into webhook_subscription_product (subscription_id, product_id) values ('s-act', 'p1');
    insert into webhook_subscription_project (subscription_id, project_id) values ('s-act', 'proj1');
    insert into webhook_delivery (id, subscription_id, event_id, seq, type, next_attempt_at, created_at)
      values ('d1', 's-act', 'e1', 1, 'trail.product.created', 1, 1);
  `);
  for (const table of [
    "webhook_subscription",
    "webhook_subscription_product",
    "webhook_subscription_project",
    "webhook_delivery",
  ]) {
    before[table] = rows(db, `select * from ${table} order by 1`);
  }
  migrate(db, through(26));
  return () => db.$client.close();
});

afterEach(() => {
  db.$client.exec(
    "delete from webhook_subscription where id not in ('s-act', 's-in')",
  );
  db.$client.exec(
    "update webhook_subscription set include_own_events = 0 where id in ('s-act', 's-in')",
  );
});

const insertSub = (fields: Record<string, unknown>) => () => {
  const row = {
    id: "s-new",
    actor_id: "alpha",
    url: "https://alpha.example.com/new",
    kind: "activity",
    secret_cipher: "sealed",
    created_at: 5,
    updated_at: 5,
    ...fields,
  };
  const columns = Object.keys(row);
  db.$client
    .prepare(
      `insert into webhook_subscription (${columns.join(", ")}) values (${columns.map((k) => `@${k}`).join(", ")})`,
    )
    .run(row);
};

test("existing subscriptions are kept as they were, with include_own_events = 0, and child rows survive", () => {
  expect(rows(db, "select * from webhook_subscription order by 1")).toEqual(
    (before.webhook_subscription as Record<string, unknown>[]).map((r) => ({
      ...r,
      include_own_events: 0,
    })),
  );
  expect(
    rows(db, "select * from webhook_subscription_product order by 1"),
  ).toEqual(before.webhook_subscription_product);
  expect(
    rows(db, "select * from webhook_subscription_project order by 1"),
  ).toEqual(before.webhook_subscription_project);
  expect(rows(db, "select * from webhook_delivery order by 1")).toEqual(
    before.webhook_delivery,
  );
  expect(rows(db, "pragma foreign_key_check")).toEqual([]);
  expect(
    rows(
      db,
      "select strict from pragma_table_list where name = 'webhook_subscription'",
    ),
  ).toEqual([{ strict: 1 }]);
});

test("a subscription inserted without include_own_events defaults to 0", () => {
  insertSub({})();
  expect(
    rows(
      db,
      "select include_own_events from webhook_subscription where id = 's-new'",
    ),
  ).toEqual([{ include_own_events: 0 }]);
});

test("an activity subscription accepts include_own_events = 1", () => {
  expect(
    errorCode(insertSub({ kind: "activity", include_own_events: 1 })),
  ).toBe("no error");
  expect(
    rows(
      db,
      "select include_own_events from webhook_subscription where id = 's-new'",
    ),
  ).toEqual([{ include_own_events: 1 }]);
});

test.each([
  [
    "an inbox subscription with include_own_events = 1",
    { kind: "inbox", include_own_events: 1 },
    "SQLITE_CONSTRAINT_CHECK",
  ],
  [
    "a non-boolean integer (2)",
    { kind: "activity", include_own_events: 2 },
    "SQLITE_CONSTRAINT_CHECK",
  ],
  [
    "a negative integer (-1)",
    { kind: "activity", include_own_events: -1 },
    "SQLITE_CONSTRAINT_CHECK",
  ],
  [
    "null include_own_events",
    { kind: "activity", include_own_events: null },
    "SQLITE_CONSTRAINT_NOTNULL",
  ],
  [
    "a text include_own_events on STRICT table",
    { kind: "activity", include_own_events: "true" },
    "SQLITE_CONSTRAINT_DATATYPE",
  ],
  [
    "a fractional include_own_events on STRICT table",
    { kind: "activity", include_own_events: 0.5 },
    "SQLITE_CONSTRAINT_DATATYPE",
  ],
])("%s is refused", (_, fields, code) => {
  expect(errorCode(insertSub(fields))).toBe(code);
});

test("an existing inbox subscription can't be changed to include_own_events = 1, nor an opt-in activity subscription changed to inbox", () => {
  expect(
    errorCode(() =>
      db.$client
        .prepare(
          "update webhook_subscription set include_own_events = 1 where id = 's-in'",
        )
        .run(),
    ),
  ).toBe("SQLITE_CONSTRAINT_CHECK");

  db.$client
    .prepare(
      "update webhook_subscription set include_own_events = 1 where id = 's-act'",
    )
    .run();
  expect(
    errorCode(() =>
      db.$client
        .prepare(
          "update webhook_subscription set kind = 'inbox' where id = 's-act'",
        )
        .run(),
    ),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
});
