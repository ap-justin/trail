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
const dir = mkdtempSync(join(tmpdir(), "trail-0039-"));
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

let db: Db;
let before: unknown[];
const rows = (sql: string) => db.$client.prepare(sql).all();
const items = () => [
  rows("select * from issue order by id"),
  rows("select * from comment order by id"),
];
const holding = (word: string) =>
  rows(
    `select d.issue_id, d.comment_id, d.part, d.written_at from search_text join search_doc d on d.id = search_text.rowid where search_text match '${word}'`,
  );
const row = (issue: string, part: string, at: number, by?: string) => ({
  issue_id: issue,
  comment_id: by ?? null,
  part,
  written_at: at,
});

// what a database held before the search: an item edited since, a finished one, a note without text
beforeAll(() => {
  db = openDatabase(join(dir, "search.db"));
  migrate(db, through(37));
  db.$client.exec(`
    insert into actor (id, kind, display_name, created_at) values ('alpha', 'bot', 'alpha', 1);
    insert into product (id, key, name, created_by, created_at, updated_at) values ('p1', 'ATL', 'atlas', 'alpha', 0, 0);
    insert into issue (id, product_id, number, type, title, description, status, result, completed_at, created_by, created_at, updated_at)
      values ('i1', 'p1', 1, 'todo', 'maple', 'birch', 'open', null, null, 'alpha', 10, 90),
        ('i2', 'p1', 2, 'todo', 'two', '', 'done', 'cedar', 80, 'alpha', 11, 80),
        ('i3', 'p1', 3, 'note', 'willow', '', 'current', null, null, 'alpha', 12, 12);
    insert into comment (id, issue_id, author_id, body, created_at) values ('c1', 'i3', 'alpha', 'poplar', 13);
    insert into activity_event (id, seq, actor_id, subject_type, subject_id, product_id, action, payload, created_at)
      values ('e1', 1, 'alpha', 'issue', 'i1', 'p1', 'issue.updated', '{"description":{"from":"","to":"birch"}}', 90);
  `);
  before = items();
  migrate(db, through(39));
  return () => db.$client.close();
});

test("every text an existing database holds is indexed, dated from its last change, and no item or comment changes", () => {
  expect(holding("maple")).toEqual([row("i1", "title", 10)]);
  expect(holding("birch")).toEqual([row("i1", "description", 90)]);
  expect(holding("cedar")).toEqual([row("i2", "result", 11)]);
  expect(holding("willow")).toEqual([row("i3", "title", 12)]);
  expect(holding("poplar")).toEqual([row("i3", "comment", 13, "c1")]);
  expect(items()).toEqual(before);
});

// a later migration that rebuilds issue or comment drops the triggers with the old table
test("the index follows every write to an item and a comment under all the migrations shipped", () => {
  migrate(db);
  db.$client.exec(`
    insert into issue (id, product_id, number, type, title, description, status, created_by, created_at, updated_at)
      values ('i4', 'p1', 4, 'todo', 'spruce', 'larch', 'open', 'alpha', 20, 20);
    update issue set title = 'aspen', description = 'linden', status = 'done', result = 'alder', completed_at = 21, updated_at = 21 where id = 'i4';
    insert into comment (id, issue_id, author_id, body, created_at) values ('c2', 'i4', 'alpha', 'hazel', 22);
    update comment set body = 'rowan' where id = 'c2';
  `);
  expect(["spruce", "larch", "hazel"].flatMap(holding)).toEqual([]);
  expect(["aspen", "linden", "alder", "rowan"].flatMap(holding)).toEqual([
    row("i4", "title", 21),
    row("i4", "description", 21),
    row("i4", "result", 21),
    row("i4", "comment", 22, "c2"),
  ]);
  // rank 1 compares the index with the texts it is of, and throws on a difference
  db.$client.exec(
    "insert into search_text (search_text, rank) values ('integrity-check', 1)",
  );
});
