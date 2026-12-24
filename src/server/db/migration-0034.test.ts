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
const dir = mkdtempSync(join(tmpdir(), "trail-0034-"));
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

// a database as it stood before 0034: ended items, an open one and a note, with comments
// hanging from them; a rebuild of issue as drizzle-kit writes it shows as a table no longer strict
beforeAll(() => {
  db = openDatabase(join(dir, "results.db"));
  migrate(db, through(33));
  db.$client.exec(`
    insert into actor (id, kind, display_name, created_at) values ('alpha', 'bot', 'alpha', 1);
    insert into product (id, key, name, created_by, created_at, updated_at) values ('p1', 'ATL', 'atlas', 'alpha', 0, 0);
    insert into issue (id, product_id, number, type, title, status, created_by, created_at, updated_at, completed_at)
      values ('done', 'p1', 1, 'issue', 'finished', 'done', 'alpha', 1, 2, 3),
        ('canceled', 'p1', 2, 'todo', 'dropped', 'canceled', 'alpha', 1, 2, 3),
        ('open', 'p1', 3, 'issue', 'still to do', 'open', 'alpha', 1, 2, null),
        ('note', 'p1', 4, 'note', 'how exports work', 'archived', 'alpha', 1, 2, null);
    insert into comment (id, issue_id, author_id, body, created_at)
      values ('c1', 'done', 'alpha', 'merged', 2), ('c2', 'open', 'alpha', 'on it', 2);
  `);
  for (const table of ["issue", "comment"]) {
    before[table] = rows(db, `select * from ${table} order by 1`);
  }
  migrate(db, through(34));
  return () => db.$client.close();
});

afterEach(() => {
  db.$client.exec("update issue set result = null");
});

test("existing items are kept as they were, without a result", () => {
  expect(rows(db, "select * from issue order by 1")).toEqual(
    (before.issue as object[]).map((r) => ({ ...r, result: null })),
  );
});

test("the rows hanging from issue survive, and issue stays strict", () => {
  expect(rows(db, "select * from comment order by 1")).toEqual(before.comment);
  expect(rows(db, "pragma foreign_key_check")).toEqual([]);
  expect(
    rows(db, "select strict from pragma_table_list where name = 'issue'"),
  ).toEqual([{ strict: 1 }]);
});

const end = (id: string, result: string) =>
  errorCode(() =>
    db.$client
      .prepare("update issue set result = ? where id = ?")
      .run(result, id),
  );

test.each(["done", "canceled"])(
  "a %s item holds a result of up to 500 characters",
  (id) => {
    expect(end(id, "x")).toBe("no error");
    expect(end(id, "é".repeat(500))).toBe("no error");
  },
);

test.each([
  ["an empty result", "done", ""],
  ["a result of 501 characters", "done", "x".repeat(501)],
  ["a result on an open item", "open", "Shipped"],
  ["a result on a note", "note", "Shipped"],
])("%s is refused", (_, id, result) => {
  expect(end(id, result)).toBe("SQLITE_CONSTRAINT_CHECK");
});
