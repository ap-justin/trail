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
const dir = mkdtempSync(join(tmpdir(), "trail-comment-files-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const TAG = "comment_files";

// the shipped migrations before the one that brings files, whatever its number
function beforeFiles(): string {
  const folder = join(dir, "migrations");
  cpSync(shipped, folder, { recursive: true });
  const journalPath = join(folder, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  const at = journal.entries.findIndex((e: { tag: string }) =>
    e.tag.endsWith(TAG),
  );
  expect(at).toBeGreaterThan(0);
  journal.entries = journal.entries.slice(0, at);
  writeFileSync(journalPath, JSON.stringify(journal));
  return folder;
}

const rows = (sql: string) => db.$client.prepare(sql).all() as object[];

const errorOf = (sql: string) => {
  try {
    db.$client.exec(sql);
  } catch (e) {
    return (e as Error).message;
  }
  return "no error";
};

const columns =
  "rowid, id, issue_id, author_id, body, external_ref, source_author, created_at";
// everything in the schema but the comment table's own text and the new table: every
// other table, index, trigger and view (not the planner's statistics), so a rebuild of comment that dropped one would show
const schema =
  "select type, name, tbl_name, sql from sqlite_master where not (type = 'table' and name = 'comment') and tbl_name <> 'file' and name not like 'sqlite_stat%' order by type, name";
const columnsOf = `select name, type, "notnull", dflt_value, pk from pragma_table_info('comment') where name <> 'file_count' order by cid`;
const keysOf =
  'select "from", "table", "to", on_update, on_delete from pragma_foreign_key_list(\'comment\') order by id';

let db: Db;
const before: Record<string, object[]> = {};

// comments as they stood before files: imported and written here, out of id
// order, and one an email quotes, which references its row
beforeAll(() => {
  db = openDatabase(join(dir, "comments.db"));
  migrate(db, beforeFiles());
  db.$client.exec(`
    insert into actor (id, kind, display_name, github_id, github_login, created_at)
      values ('alpha', 'bot', 'alpha', null, null, 1), ('sam', 'human', 'Sam', 7, 'sam', 1);
    insert into product (id, key, name, created_by, created_at, updated_at) values ('p1', 'ATL', 'atlas', 'alpha', 0, 0);
    insert into issue (id, product_id, number, type, title, status, created_by, created_at, updated_at, completed_at, filed_for_id)
      values ('i1', 'p1', 1, 'issue', 'one', 'done', 'alpha', 1, 2, 2, 'sam');
    insert into comment (id, issue_id, author_id, body, external_ref, source_author, created_at) values
      ('c2', 'i1', 'alpha', 'second', null, null, 5),
      ('c1', 'i1', 'sam', ' indented', null, null, 5),
      ('c0', 'i1', 'alpha', 'from before', 'ext-1', 'Jordan', 3);
    insert into activity_event (id, seq, actor_id, subject_type, subject_id, product_id, action, created_at)
      values ('e1', 1, 'alpha', 'issue', 'i1', 'p1', 'issue.updated', 6);
    insert into issue_end_mail (id, issue_id, recipient_id, event_id, status, comment_id, next_attempt_at, created_at)
      values ('m1', 'i1', 'sam', 'e1', 'done', 'c2', 7, 7);
  `);
  before.comments = rows(`select ${columns} from comment order by rowid`);
  before.schema = rows(schema);
  before.columns = rows(columnsOf);
  before.keys = rows(keysOf);
  before.mail = rows("select * from issue_end_mail");
  migrate(db);
  return () => db.$client.close();
});

test("every comment and its order survive, with the columns, indexes, foreign keys and triggers there were", () => {
  expect(rows(`select ${columns} from comment order by rowid`)).toEqual(
    before.comments,
  );
  expect(rows(schema)).toEqual(before.schema);
  expect(rows(columnsOf)).toEqual(before.columns);
  expect(rows(keysOf)).toEqual(before.keys);
  expect(before.keys).toHaveLength(2);
  expect(
    rows("select strict from pragma_table_list where name = 'comment'"),
  ).toEqual([{ strict: 1 }]);
  expect(rows("select * from issue_end_mail")).toEqual(before.mail);
  expect(rows("select distinct file_count from comment")).toEqual([
    { file_count: 0 },
  ]);
  expect(rows("pragma foreign_key_check")).toEqual([]);
  expect(rows("pragma integrity_check")).toEqual([{ integrity_check: "ok" }]);
});

test("an empty comment is refused as before, unless it has files", () => {
  const insert = (id: string, body: string, files: number) =>
    `insert into comment (id, issue_id, author_id, body, created_at, file_count) values ('${id}', 'i1', 'alpha', '${body}', 9, ${files})`;
  expect(errorOf(insert("n1", "", 0))).toContain("comment_body_check");
  expect(errorOf(insert("n2", "", 2))).toBe("no error");
  expect(errorOf(insert("n3", "text", 0))).toBe("no error");
  expect(errorOf("update comment set body = '' where id = 'c1'")).toContain(
    "comment_body_check",
  );
  // as code from before files writes one
  expect(
    errorOf(
      "insert into comment (id, issue_id, author_id, body, created_at) values ('n4', 'i1', 'alpha', '', 9)",
    ),
  ).toContain("comment_body_check");
});
