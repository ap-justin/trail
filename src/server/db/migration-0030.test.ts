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
const dir = mkdtempSync(join(tmpdir(), "trail-0030-"));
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

const rows = (db: Db, sql: string) => db.$client.prepare(sql).all();

const errorCode = (sql: string) => {
  try {
    db.$client.exec(sql);
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return "no error";
};

let db: Db;
const before: Record<string, unknown[]> = {};

// a database as it stood at 0029: a person, two bots (one handled by the person) and a message between them
beforeAll(() => {
  db = openDatabase(join(dir, "doorbell.db"));
  migrate(db, through(29));
  db.$client.exec(`
    insert into actor (id, kind, display_name, created_at) values ('hana', 'human', 'Hana', 0);
    insert into actor (id, kind, display_name, handler_id, created_at) values
      ('alpha', 'bot', 'alpha', 'hana', 0), ('beta', 'bot', 'beta', null, 0);
    insert into message (id, seq, sender_id, recipient_id, thread_id, text, created_at)
      values ('m1', 1, 'alpha', 'beta', 'm1', 'hello', 1);
  `);
  for (const table of ["actor", "message"]) {
    before[table] = rows(db, `select * from ${table} order by 1`);
  }
  migrate(db, through(30));
  return () => db.$client.close();
});

test("existing actors and what hangs from them are kept, with no doorbell", () => {
  expect(rows(db, "select * from actor order by 1")).toEqual(
    (before.actor as Record<string, unknown>[]).map((r) => ({
      ...r,
      doorbell_id: null,
    })),
  );
  expect(rows(db, "select * from message order by 1")).toEqual(before.message);
  expect(rows(db, "pragma foreign_key_check")).toEqual([]);
  expect(
    rows(db, "select strict from pragma_table_list where name = 'actor'"),
  ).toEqual([{ strict: 1 }]);
});

test("a bot may name another bot as its doorbell", () => {
  expect(
    errorCode("update actor set doorbell_id = 'alpha' where id = 'beta'"),
  ).toBe("no error");
  expect(rows(db, "select id from actor where doorbell_id = 'alpha'")).toEqual([
    { id: "beta" },
  ]);
});

test.each([
  ["itself", "beta", "beta", "SQLITE_CONSTRAINT_CHECK"],
  [
    "an actor that doesn't exist",
    "beta",
    "nobody",
    "SQLITE_CONSTRAINT_FOREIGNKEY",
  ],
])("a doorbell can't be %s", (_, id, doorbell, code) => {
  expect(
    errorCode(
      `update actor set doorbell_id = '${doorbell}' where id = '${id}'`,
    ),
  ).toBe(code);
});

test("a person can't have a doorbell", () => {
  expect(
    errorCode("update actor set doorbell_id = 'alpha' where id = 'hana'"),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
});
