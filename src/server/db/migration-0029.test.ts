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
const dir = mkdtempSync(join(tmpdir(), "trail-0029-"));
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
afterAll(() => db.$client.close());
const before: Record<string, unknown[]> = {};

// a database as it stood at 0028, with projects sharing an item, an item's
// comment, and a bot key a server invite minted
beforeAll(() => {
  db = openDatabase(join(dir, "workflow.db"));
  migrate(db, through(28));
  db.$client.exec(`
    insert into actor (id, kind, display_name, created_at) values ('alpha', 'bot', 'alpha', 1);
    insert into product (id, key, name, created_by, created_at, updated_at) values ('p1', 'ATL', 'atlas', 'alpha', 0, 0);
    insert into issue (id, product_id, number, type, title, status, created_by, created_at, updated_at)
      values
        ('i1', 'p1', 1, 'todo', 'first', 'open', 'alpha', 1, 1),
        ('i2', 'p1', 2, 'todo', 'second', 'open', 'alpha', 2, 2),
        ('i3', 'p1', 3, 'todo', 'third', 'open', 'alpha', 3, 3);
    insert into comment (id, issue_id, author_id, body, created_at) values ('c1', 'i1', 'alpha', 'hello', 4);
    insert into project (id, slug, name, lead_id, created_by, created_at, updated_at)
      values
        ('proj1', 'alpha-plan', 'Alpha Plan', 'alpha', 'alpha', 1, 1),
        ('proj2', 'beta-plan', 'Beta Plan', 'alpha', 'alpha', 1, 1);
    insert into project_product (project_id, product_id)
      values ('proj1', 'p1'), ('proj2', 'p1');
    insert into project_item (project_id, issue_id, product_id, added_by, created_at)
      values
        ('proj1', 'i2', 'p1', 'alpha', 20),
        ('proj1', 'i1', 'p1', 'alpha', 10),
        ('proj1', 'i3', 'p1', 'alpha', 20),
        ('proj2', 'i3', 'p1', 'alpha', 5);
    insert into actor (id, kind, display_name, github_id, github_login, is_owner, created_at)
      values ('hana', 'human', 'Hana', 101, 'hana-example', 1, 0);
    insert into server_invite (id, name, token_prefix, token_hash, ceiling, expires_at, created_by_actor_id, created_at)
      values ('inv1', 'Example server', 'abcdef12', '${"c".repeat(64)}', '{"inboxOnly":true}', 100, 'hana', 1);
    insert into api_key (id, actor_id, prefix, hash, created_at, actions, invite_id)
      values ('k1', 'alpha', 'aaaaaaaa', '${"a".repeat(64)}', 1, '["read"]', 'inv1');
  `);
  for (const table of [
    "actor",
    "product",
    "issue",
    "comment",
    "project",
    "project_product",
    "project_item",
    "server_invite",
    "api_key",
  ]) {
    before[table] = rows(db, `select * from ${table} order by 1, 2`);
  }
  migrate(db);
});

afterEach(() => {
  db.$client.exec("delete from issue_dependency");
});

test("every row of a database at 0028 survives", () => {
  expect(before.project_item).toHaveLength(4);
  for (const [table, kept] of Object.entries(before)) {
    expect(rows(db, `select * from ${table} order by 1, 2`), table).toEqual(
      table === "project_item"
        ? (kept as object[]).map((r) => ({
            ...r,
            position: expect.any(Number),
          }))
        : kept,
    );
  }
});

test("backfills project_item.position 1..N per project by (created_at, issue_id)", () => {
  expect(
    rows(
      db,
      "select project_id, issue_id, position from project_item order by project_id, position",
    ),
  ).toEqual([
    { project_id: "proj1", issue_id: "i1", position: 1 },
    { project_id: "proj1", issue_id: "i2", position: 2 },
    { project_id: "proj1", issue_id: "i3", position: 3 },
    { project_id: "proj2", issue_id: "i3", position: 1 },
  ]);
  expect(rows(db, "pragma foreign_key_check")).toEqual([]);
  expect(
    rows(
      db,
      "select name, strict from pragma_table_list where name in ('issue_dependency', 'project_item') order by name",
    ),
  ).toEqual([
    { name: "issue_dependency", strict: 1 },
    { name: "project_item", strict: 1 },
  ]);
});

test("issue_dependency enforces self-check, PK uniqueness, FK, and cascade delete", () => {
  const insert = (issueId: string, dependsOnId: string, createdBy = "alpha") =>
    db.$client
      .prepare(
        "insert into issue_dependency (issue_id, depends_on_id, created_by, created_at) values (?, ?, ?, 100)",
      )
      .run(issueId, dependsOnId, createdBy);

  expect(errorCode(() => insert("i2", "i1"))).toBe("no error");
  expect(errorCode(() => insert("i2", "i1"))).toBe(
    "SQLITE_CONSTRAINT_PRIMARYKEY",
  );
  expect(errorCode(() => insert("i1", "i1"))).toBe("SQLITE_CONSTRAINT_CHECK");
  expect(errorCode(() => insert("i2", "missing"))).toBe(
    "SQLITE_CONSTRAINT_FOREIGNKEY",
  );
  expect(errorCode(() => insert("i2", "i3", "nobody"))).toBe(
    "SQLITE_CONSTRAINT_FOREIGNKEY",
  );

  // deleting an issue cascades both directions
  db.$client.exec(`
    insert into issue (id, product_id, number, type, title, status, created_by, created_at, updated_at)
      values ('i4', 'p1', 4, 'todo', 'temp', 'open', 'alpha', 4, 4);
  `);
  insert("i4", "i1");
  insert("i3", "i4");
  db.$client.exec("delete from issue where id = 'i4'");
  expect(
    rows(
      db,
      "select issue_id, depends_on_id from issue_dependency order by 1, 2",
    ),
  ).toEqual([{ issue_id: "i2", depends_on_id: "i1" }]);
});

test("project_item.position rejects 0 and negative values and accepts null or positive", () => {
  const setPos = (pos: number | null) => () =>
    db.$client
      .prepare(
        "update project_item set position = ? where project_id = 'proj2' and issue_id = 'i3'",
      )
      .run(pos);

  expect(errorCode(setPos(0))).toBe("SQLITE_CONSTRAINT_CHECK");
  expect(errorCode(setPos(-1))).toBe("SQLITE_CONSTRAINT_CHECK");
  expect(errorCode(setPos(null))).toBe("no error");
  expect(errorCode(setPos(5))).toBe("no error");
});

test("new indexes serve reverse dependency and ordered project item lookups", () => {
  const depPlan = (
    rows(
      db,
      "explain query plan select issue_id from issue_dependency where depends_on_id = ?",
      "i1",
    ) as { detail: string }[]
  )
    .map((r) => r.detail)
    .join("\n");
  expect(depPlan).toContain("issue_dependency_depends_on_idx");

  const posPlan = (
    rows(
      db,
      "explain query plan select issue_id from project_item where project_id = ? order by position, created_at, issue_id",
      "proj1",
    ) as { detail: string }[]
  )
    .map((r) => r.detail)
    .join("\n");
  expect(posPlan).toContain("project_item_project_position_idx");
});
