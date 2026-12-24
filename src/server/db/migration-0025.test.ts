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
const dir = mkdtempSync(join(tmpdir(), "trail-0025-"));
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

// a database as it stood at 0024: an issue and a note, each with a row hanging from it, so a
// change to issue that touched existing rows, or rebuilt the table its children hang from, shows
beforeAll(() => {
  db = openDatabase(join(dir, "waiting.db"));
  migrate(db, through(24));
  db.$client.exec(`
    insert into actor (id, kind, display_name, github_id, github_login, is_owner, created_at)
      values ('hana', 'human', 'Hana', 101, 'hana-example', 1, 0);
    insert into actor (id, kind, display_name, created_at) values ('alpha', 'bot', 'alpha', 1);
    insert into product (id, key, name, created_by, created_at, updated_at) values ('p1', 'ATL', 'atlas', 'alpha', 0, 0);
    insert into issue (id, product_id, number, type, title, status, created_by, filed_for_id, created_at, updated_at)
      values ('i1', 'p1', 1, 'issue', 'an issue', 'open', 'alpha', 'hana', 1, 2);
    insert into issue (id, product_id, number, type, title, status, created_by, created_at, updated_at)
      values ('n1', 'p1', 2, 'note', 'a note', 'current', 'alpha', 1, 2);
    insert into note_about (note_id, item_id) values ('n1', 'i1');
    insert into comment (id, issue_id, author_id, body, created_at) values ('c1', 'i1', 'alpha', 'on it', 2);
  `);
  for (const table of ["issue", "note_about", "comment"]) {
    before[table] = rows(db, `select * from ${table} order by 1`);
  }
  migrate(db);
  return () => db.$client.close();
});

afterEach(() => {
  db.$client.exec(`
    update issue set waiting_on = null, ask = null, waiting_since = null, waiting_set_by = null;
  `);
});

test("existing issues and notes are kept as they were, waiting on nobody", () => {
  expect(rows(db, "select * from issue order by 1")).toEqual(
    (before.issue as object[]).map((r) => ({
      ...r,
      waiting_on: null,
      ask: null,
      waiting_since: null,
      waiting_set_by: null,
      // 0032 adds it; its own test holds its rules
      choices: null,
    })),
  );
});

test("the rows hanging from issue survive, and issue stays strict", () => {
  expect(rows(db, "select * from note_about order by 1")).toEqual(
    before.note_about,
  );
  expect(rows(db, "select * from comment order by 1")).toEqual(before.comment);
  expect(rows(db, "pragma foreign_key_check")).toEqual([]);
  expect(
    rows(db, "select strict from pragma_table_list where name = 'issue'"),
  ).toEqual([{ strict: 1 }]);
});

type Waiting = {
  waiting_on: unknown;
  ask: unknown;
  waiting_since: unknown;
  waiting_set_by: unknown;
};
const full: Waiting = {
  waiting_on: "Hana",
  ask: "Which region should the bucket live in?",
  waiting_since: 1_700_000_000_000,
  waiting_set_by: "alpha",
};

const wait =
  (id: string, fields: Partial<Waiting> = {}) =>
  () =>
    db.$client
      .prepare(
        "update issue set waiting_on = @waiting_on, ask = @ask, waiting_since = @waiting_since, waiting_set_by = @waiting_set_by where id = @id",
      )
      .run({ ...full, ...fields, id });

test("an issue can wait on a person with an ask, kept as sent", () => {
  expect(errorCode(wait("i1", { waiting_on: "Ops Team" }))).toBe("no error");
  expect(
    rows(
      db,
      "select waiting_on, ask, waiting_since, waiting_set_by from issue where id = 'i1'",
    ),
  ).toEqual([{ ...full, waiting_on: "Ops Team" }]);
});

test("an issue can stop waiting by clearing all four", () => {
  wait("i1")();
  expect(
    errorCode(
      wait("i1", {
        waiting_on: null,
        ask: null,
        waiting_since: null,
        waiting_set_by: null,
      }),
    ),
  ).toBe("no error");
});

test.each([
  ["no ask", { ask: null }],
  ["no since", { waiting_since: null }],
  ["no setter", { waiting_set_by: null }],
  ["an ask but nobody waited on", { waiting_on: null }],
  ["an empty name", { waiting_on: "" }],
  ["a name with surrounding space", { waiting_on: " Hana" }],
  ["a name of only space", { waiting_on: "   " }],
  ["a name over 60 characters", { waiting_on: "x".repeat(61) }],
  ["an empty ask", { ask: "" }],
  ["an ask over 280 characters", { ask: "x".repeat(281) }],
])("a wait with %s is refused", (_, fields) => {
  expect(errorCode(wait("i1", fields))).toBe("SQLITE_CONSTRAINT_CHECK");
});

test("the bounds themselves are accepted, counted in characters", () => {
  expect(
    errorCode(wait("i1", { waiting_on: "é".repeat(60), ask: "x".repeat(280) })),
  ).toBe("no error");
  expect(errorCode(wait("i1", { waiting_on: "H", ask: "?" }))).toBe("no error");
});

test("a note never waits", () => {
  expect(errorCode(wait("n1"))).toBe("SQLITE_CONSTRAINT_CHECK");
});

test("whoever set the wait must be an actor", () => {
  expect(errorCode(wait("i1", { waiting_set_by: "nobody" }))).toBe(
    "SQLITE_CONSTRAINT_FOREIGNKEY",
  );
});

test("a case-insensitive lookup by who an issue waits on reads the partial index", () => {
  const plan = (
    rows(
      db,
      "explain query plan select id from issue where waiting_on = ? collate nocase",
      "hana",
    ) as { detail: string }[]
  )
    .map((r) => r.detail)
    .join("\n");
  expect(plan).toContain("issue_waiting_on_idx");
  wait("i1")();
  expect(
    rows(
      db,
      "select id from issue where waiting_on = ? collate nocase",
      "HANA",
    ),
  ).toEqual([{ id: "i1" }]);
});
