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
const dir = mkdtempSync(join(tmpdir(), "trail-0032-"));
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

// a database as it stood at 0031: an item that waits and one that doesn't, each with a row
// hanging from it, so a rebuild of issue, which would drop those rows, shows
beforeAll(() => {
  db = openDatabase(join(dir, "choices.db"));
  migrate(db, through(31));
  db.$client.exec(`
    insert into actor (id, kind, display_name, created_at) values ('alpha', 'bot', 'alpha', 1);
    insert into product (id, key, name, created_by, created_at, updated_at) values ('p1', 'ATL', 'atlas', 'alpha', 0, 0);
    insert into issue (id, product_id, number, type, title, status, created_by, created_at, updated_at, waiting_on, ask, waiting_since, waiting_set_by)
      values ('i1', 'p1', 1, 'issue', 'waits', 'open', 'alpha', 1, 2, 'Hana', 'Which region?', 3, 'alpha');
    insert into issue (id, product_id, number, type, title, status, created_by, created_at, updated_at)
      values ('i2', 'p1', 2, 'issue', 'waits on nobody', 'open', 'alpha', 1, 2);
    insert into comment (id, issue_id, author_id, body, created_at)
      values ('c1', 'i1', 'alpha', 'asked', 2), ('c2', 'i2', 'alpha', 'on it', 2);
  `);
  for (const table of ["issue", "comment"]) {
    before[table] = rows(db, `select * from ${table} order by 1`);
  }
  migrate(db, through(32));
  return () => db.$client.close();
});

afterEach(() => {
  db.$client.exec("update issue set choices = null");
});

test("existing items are kept as they were, their asks offering no choices", () => {
  expect(rows(db, "select * from issue order by 1")).toEqual(
    (before.issue as object[]).map((r) => ({ ...r, choices: null })),
  );
});

test("the rows hanging from issue survive, and issue stays strict", () => {
  expect(rows(db, "select * from comment order by 1")).toEqual(before.comment);
  expect(rows(db, "pragma foreign_key_check")).toEqual([]);
  expect(
    rows(db, "select strict from pragma_table_list where name = 'issue'"),
  ).toEqual([{ strict: 1 }]);
});

const offer = (id: string, choices: string) =>
  errorCode(() =>
    db.$client
      .prepare("update issue set choices = ? where id = ?")
      .run(choices, id),
  );

test("a waiting item holds two to four choices", () => {
  expect(offer("i1", '["a","b"]')).toBe("no error");
  expect(offer("i1", '["a","b","c","d"]')).toBe("no error");
});

test.each([
  ["one choice", '["a"]'],
  ["five choices", '["a","b","c","d","e"]'],
  ["something other than a list", '{"a":1,"b":2}'],
])("%s is refused", (_, choices) => {
  expect(offer("i1", choices)).toBe("SQLITE_CONSTRAINT_CHECK");
});

test("an item that waits on nobody holds no choices", () => {
  expect(offer("i2", '["a","b"]')).toBe("SQLITE_CONSTRAINT_CHECK");
});
