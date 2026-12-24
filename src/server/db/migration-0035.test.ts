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
import { afterAll, beforeAll, expect, test } from "vitest";
import { type Db, migrate, openDatabase } from "./client.js";

const shipped = fileURLToPath(new URL("./migrations", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "trail-0035-"));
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

const rows = (db: Db, sql: string) => db.$client.prepare(sql).all() as object[];

const errorCode = (sql: string) => {
  try {
    db.$client.exec(sql);
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return "no error";
};

const inboxIndexes =
  "select name, sql from sqlite_master where type = 'index' and tbl_name = 'item_inbox' and sql is not null order by name";

let db: Db;
const before: Record<string, object[]> = {};

// a database as it stood before parking: inbox entries unread, read, muted and
// without a notice, and a comment on an item
beforeAll(() => {
  db = openDatabase(join(dir, "parked.db"));
  migrate(db, through(34));
  db.$client.exec(`
    insert into actor (id, kind, display_name, created_at)
      values ('alpha', 'bot', 'alpha', 1), ('beta', 'bot', 'beta', 1);
    insert into product (id, key, name, created_by, created_at, updated_at) values ('p1', 'ATL', 'atlas', 'alpha', 0, 0);
    insert into issue (id, product_id, number, type, title, status, created_by, created_at, updated_at, completed_at)
      values ('i1', 'p1', 1, 'todo', 'open one', 'open', 'alpha', 1, 2, null), ('i2', 'p1', 2, 'todo', 'finished one', 'done', 'alpha', 1, 2, 2);
    insert into comment (id, issue_id, author_id, body, created_at) values ('c1', 'i1', 'alpha', 'on it', 2);
    insert into item_inbox (bot_id, issue_id, following, notice_id, reason, created_at, read_at)
      values ('alpha', 'i1', 1, 'n1', 'assigned', 3, null), ('beta', 'i1', 0, 'n2', 'mention', 4, 5),
        ('alpha', 'i2', null, 'n3', 'ended', 6, null), ('beta', 'i2', 1, null, null, null, null);
  `);
  for (const table of ["issue", "comment", "item_inbox"]) {
    before[table] = rows(db, `select * from ${table} order by 1, 2`);
  }
  before.indexes = rows(db, inboxIndexes);
  migrate(db, through(35));
  return () => db.$client.close();
});

test("every inbox entry survives, unread and read and muted alike, with the table's indexes", () => {
  expect(rows(db, "select * from item_inbox order by 1, 2")).toEqual(
    before.item_inbox,
  );
  expect(rows(db, inboxIndexes)).toEqual(before.indexes);
});

test("items stay as they were, none parked, and keep what hangs from them", () => {
  expect(rows(db, "select * from issue order by 1, 2")).toEqual(
    before.issue?.map((row) =>
      expect.objectContaining({
        ...row,
        parked_until: null,
        parked_reason: null,
        parked_by: null,
      }),
    ),
  );
  expect(rows(db, "select * from comment order by 1, 2")).toEqual(
    before.comment,
  );
  expect(rows(db, "pragma foreign_key_check")).toEqual([]);
  expect(
    rows(
      db,
      "select name, strict from pragma_table_list where name in ('issue', 'item_inbox') order by name",
    ),
  ).toEqual([
    { name: "issue", strict: 1 },
    { name: "item_inbox", strict: 1 },
  ]);
});

test("an inbox entry takes the reason due and still no made-up one", () => {
  const reason = (value: string) =>
    errorCode(
      `update item_inbox set reason = '${value}' where notice_id = 'n1'`,
    );
  expect(reason("due")).toBe("no error");
  expect(reason("later")).toBe("SQLITE_CONSTRAINT_CHECK");
});

test.each([
  ["no reason", "i1", "parked_until = 9, parked_by = 'alpha'"],
  ["nobody who parked it", "i1", "parked_until = 9, parked_reason = 'x'"],
  ["no date", "i1", "parked_reason = 'x', parked_by = 'alpha'"],
  [
    "an empty reason",
    "i1",
    "parked_until = 9, parked_reason = '', parked_by = 'alpha'",
  ],
  [
    "a finished item",
    "i2",
    "parked_until = 9, parked_reason = 'x', parked_by = 'alpha'",
  ],
])("a park with %s is refused", (_, id, set) => {
  expect(errorCode(`update issue set ${set} where id = '${id}'`)).toBe(
    "SQLITE_CONSTRAINT_CHECK",
  );
});
