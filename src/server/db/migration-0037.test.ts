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
const dir = mkdtempSync(join(tmpdir(), "trail-0037-"));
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

const rows = (sql: string) => db.$client.prepare(sql).all() as object[];
const entries = () => rows("select * from item_inbox order by 1, 2");
const table = () =>
  rows(
    "select name, sql from sqlite_master where tbl_name = 'item_inbox' and type = 'index' and sql is not null union all select name, strict from pragma_table_list where name = 'item_inbox' order by 1",
  );

let db: Db;
let before: { entries: object[]; table: object[] };

// inbox entries as they stood before quiet notices: unread, read, muted and without a notice
beforeAll(() => {
  db = openDatabase(join(dir, "quiet.db"));
  migrate(db, through(36));
  db.$client.exec(`
    insert into actor (id, kind, display_name, created_at)
      values ('alpha', 'bot', 'alpha', 1), ('beta', 'bot', 'beta', 1);
    insert into product (id, key, name, created_by, created_at, updated_at) values ('p1', 'ATL', 'atlas', 'alpha', 0, 0);
    insert into issue (id, product_id, number, type, title, status, created_by, created_at, updated_at)
      values ('i1', 'p1', 1, 'todo', 'one', 'open', 'alpha', 1, 2), ('i2', 'p1', 2, 'todo', 'two', 'open', 'alpha', 1, 2);
    insert into item_inbox (bot_id, issue_id, following, notice_id, reason, created_at, read_at)
      values ('alpha', 'i1', 1, 'n1', 'due', 3, null), ('beta', 'i1', 0, 'n2', 'mention', 4, 5),
        ('alpha', 'i2', null, 'n3', 'ended', 6, null), ('beta', 'i2', 1, null, null, null, null);
  `);
  before = { entries: entries(), table: table() };
  migrate(db, through(37));
  return () => db.$client.close();
});

test("every inbox entry survives as it was, in a table with the same indexes", () => {
  expect(entries()).toEqual(before.entries);
  expect(table()).toEqual(before.table);
});

test("an inbox entry takes the reason quiet and still no made-up one", () => {
  const set = (reason: string) => () =>
    db.$client
      .prepare("update item_inbox set reason = ? where notice_id = 'n1'")
      .run(reason);
  expect(set("quiet")).not.toThrow();
  expect(set("later")).toThrow(/CHECK constraint failed/);
});
