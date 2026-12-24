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
const dir = mkdtempSync(join(tmpdir(), "trail-0028-"));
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

const HASH = "c".repeat(64);
let db: Db;
afterAll(() => db.$client.close());
const before: Record<string, unknown[]> = {};

// a database as it stood at 0027: a key with grants, a webhook on it, and one
// access request of each kind, so the rebuild of bot_access_request must keep rows
beforeAll(() => {
  db = openDatabase(join(dir, "server-invites.db"));
  migrate(db, through(27));
  db.$client.exec(`
    insert into actor (id, kind, display_name, github_id, github_login, is_owner, created_at)
      values ('hana', 'human', 'Hana', 101, 'hana-example', 1, 0);
    insert into actor (id, kind, display_name, label, title, created_at)
      values ('alpha', 'bot', 'alpha', 'agent-alpha', 'Builder', 1);
    insert into product (id, key, name, created_by, created_at, updated_at)
      values ('p1', 'ATL', 'atlas', 'alpha', 0, 0);
    insert into api_key (id, actor_id, prefix, hash, created_at, actions) values
      ('k1', 'alpha', 'aaaaaaaa', '${"a".repeat(64)}', 1, '["read"]');
    insert into api_key_product (api_key_id, product_id) values ('k1', 'p1');
    insert into webhook_subscription (id, actor_id, url, kind, secret_cipher, api_key_id, created_at, updated_at)
      values ('s1', 'alpha', 'https://x.test/hook', 'inbox', 'sealed', 'k1', 1, 1);
    insert into bot_access_request (id, kind, status, user_code, poll_token_hash, requested_name, requested_scope, expires_at, created_at)
      values ('r-signup', 'signup', 'pending', 'ABCD-EFGH', '${"1".repeat(64)}', 'beta', '{"inboxOnly":true}', 10, 1);
    insert into bot_access_request (id, kind, status, user_code, poll_token_hash, actor_id, api_key_id, requested_scope, approved_scope, decided_by_actor_id, decided_at, claimed_at, expires_at, created_at)
      values ('r-edit', 'scope_edit', 'claimed', 'JKLM-NPQR', '${"2".repeat(64)}', 'alpha', 'k1', '{"products":["ATL"]}', '{"products":["ATL"]}', 'hana', 2, 3, 10, 1);
  `);
  for (const table of [
    "api_key",
    "api_key_product",
    "webhook_subscription",
    "bot_access_request",
  ]) {
    before[table] = rows(db, `select * from ${table} order by 1`);
  }
  migrate(db);
});

afterEach(() => {
  db.$client.exec(`
    update api_key set invite_id = null;
    delete from bot_access_request where id not in ('r-signup', 'r-edit');
    delete from server_invite;
  `);
});

let prefixSeq = 0;
const insertInvite = (id: string, overrides: Record<string, unknown> = {}) => {
  const row = {
    id,
    name: "Example server",
    token_prefix: (++prefixSeq).toString(16).padStart(8, "0"),
    token_hash: HASH,
    ceiling: '{"inboxOnly":true}',
    max_bots: null,
    expires_at: 100,
    created_by_actor_id: "hana",
    created_at: 1,
    ...overrides,
  };
  const cols = Object.keys(row);
  return errorCode(() =>
    db.$client
      .prepare(
        `insert into server_invite (${cols.join(", ")}) values (${cols.map(() => "?").join(", ")})`,
      )
      .run(...Object.values(row)),
  );
};

test("keys, grants, webhooks and access requests survive with null invite fields and skip_inbox set to 0", () => {
  expect(rows(db, "select * from api_key order by 1")).toEqual(
    (before.api_key as object[]).map((r) => ({ ...r, invite_id: null })),
  );
  expect(rows(db, "select * from api_key_product order by 1")).toEqual(
    before.api_key_product,
  );
  expect(rows(db, "select * from webhook_subscription order by 1")).toEqual(
    (before.webhook_subscription as object[]).map((r) => ({
      ...r,
      skip_inbox: 0,
    })),
  );
  expect(rows(db, "select * from bot_access_request order by 1")).toEqual(
    (before.bot_access_request as object[]).map((r) => ({
      ...r,
      invite_id: null,
      invite_max_bots: null,
      invite_ttl_days: null,
    })),
  );
  expect(rows(db, "pragma foreign_key_check")).toEqual([]);
  expect(
    rows(
      db,
      "select name, strict from pragma_table_list where name in ('bot_access_request', 'server_invite') order by name",
    ),
  ).toEqual([
    { name: "bot_access_request", strict: 1 },
    { name: "server_invite", strict: 1 },
  ]);
  expect(
    rows(
      db,
      "select name from sqlite_master where type = 'index' and tbl_name = 'bot_access_request' and name not like 'sqlite_%' order by name",
    ),
  ).toEqual([
    { name: "bot_access_request_api_key_idx" },
    { name: "bot_access_request_invite_idx" },
    { name: "bot_access_request_pending_user_code_unique" },
    { name: "bot_access_request_poll_token_hash_unique" },
    { name: "bot_access_request_status_expires_idx" },
    { name: "bot_access_request_user_code_idx" },
  ]);
});

test("server_invite checks its name, token shape, ceiling and bot limit", () => {
  expect(insertInvite("inv1")).toBe("no error");
  expect(insertInvite("inv2", { name: " padded" })).toBe(
    "SQLITE_CONSTRAINT_CHECK",
  );
  expect(insertInvite("inv3", { name: "" })).toBe("SQLITE_CONSTRAINT_CHECK");
  expect(insertInvite("inv4", { name: "x".repeat(81) })).toBe(
    "SQLITE_CONSTRAINT_CHECK",
  );
  expect(insertInvite("inv5", { token_prefix: "ABCDEF12" })).toBe(
    "SQLITE_CONSTRAINT_CHECK",
  );
  expect(insertInvite("inv6", { token_hash: "z".repeat(64) })).toBe(
    "SQLITE_CONSTRAINT_CHECK",
  );
  expect(insertInvite("inv7", { ceiling: "[]" })).toBe(
    "SQLITE_CONSTRAINT_CHECK",
  );
  expect(insertInvite("inv8", { max_bots: 0 })).toBe("SQLITE_CONSTRAINT_CHECK");
  expect(insertInvite("inv9", { max_bots: 20 })).toBe("no error");
  expect(insertInvite("inv10", { token_prefix: "xyz10000" })).toBe(
    "SQLITE_CONSTRAINT_CHECK",
  );
  expect(insertInvite("inv11", { token_prefix: "abc10000" })).toBe("no error");
  expect(insertInvite("inv12", { token_prefix: "abc10000" })).toBe(
    "SQLITE_CONSTRAINT_UNIQUE",
  );
  expect(insertInvite("inv13", { created_by_actor_id: "nobody" })).toBe(
    "SQLITE_CONSTRAINT_FOREIGNKEY",
  );
});

test("api_key.invite_id must name a server invite", () => {
  expect(insertInvite("a1b2c3d4")).toBe("no error");
  expect(
    errorCode(() =>
      db.$client.exec(
        "update api_key set invite_id = 'a1b2c3d4' where id = 'k1'",
      ),
    ),
  ).toBe("no error");
  expect(
    errorCode(() =>
      db.$client.exec("update api_key set invite_id = 'nope' where id = 'k1'"),
    ),
  ).toBe("SQLITE_CONSTRAINT_FOREIGNKEY");
});

const insertRequest = (values: Record<string, unknown>) => {
  const cols = Object.keys(values);
  return errorCode(() =>
    db.$client
      .prepare(
        `insert into bot_access_request (${cols.join(", ")}) values (${cols.map(() => "?").join(", ")})`,
      )
      .run(...Object.values(values)),
  );
};

let seq = 0;
const token = () => (++seq).toString(16).padStart(64, "0");

test("an invite request carries a name and its settings, no actor, and names its invite only once claimed", () => {
  expect(insertInvite("e1e1e1e1")).toBe("no error");
  const base = {
    kind: "invite",
    requested_name: "Example server",
    requested_scope: '{"inboxOnly":true}',
    expires_at: 10,
    created_at: 1,
  };
  expect(
    insertRequest({
      ...base,
      id: "i-pending",
      user_code: "AAAA-BBBB",
      poll_token_hash: token(),
      invite_ttl_days: 30,
    }),
  ).toBe("no error");
  expect(
    insertRequest({
      ...base,
      id: "i-no-ttl",
      user_code: "AAAA-CCCC",
      poll_token_hash: token(),
    }),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
  expect(
    insertRequest({
      ...base,
      id: "i-ttl-big",
      user_code: "AAAA-DDDD",
      poll_token_hash: token(),
      invite_ttl_days: 366,
    }),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
  expect(
    insertRequest({
      ...base,
      id: "i-max-zero",
      user_code: "AAAA-EEEE",
      poll_token_hash: token(),
      invite_ttl_days: 30,
      invite_max_bots: 0,
    }),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
  expect(
    insertRequest({
      ...base,
      id: "i-actor",
      user_code: "AAAA-FFFF",
      poll_token_hash: token(),
      invite_ttl_days: 30,
      actor_id: "alpha",
    }),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
  expect(
    insertRequest({
      ...base,
      id: "i-early-link",
      user_code: "AAAA-GGGG",
      poll_token_hash: token(),
      invite_ttl_days: 30,
      invite_id: "e1e1e1e1",
    }),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
  expect(
    insertRequest({
      ...base,
      id: "i-claimed",
      status: "claimed",
      user_code: "AAAA-HHHH",
      poll_token_hash: token(),
      invite_ttl_days: 30,
      approved_name: "Example server",
      approved_scope: '{"inboxOnly":true}',
      decided_by_actor_id: "hana",
      decided_at: 2,
      claimed_at: 3,
      invite_id: "e1e1e1e1",
    }),
  ).toBe("no error");
  // an owner decides every invite request; only signups joined through an invite have no decider
  expect(
    insertRequest({
      ...base,
      id: "i-undecided",
      status: "claimed",
      user_code: "AAAA-KKKK",
      poll_token_hash: token(),
      invite_ttl_days: 30,
      approved_name: "Example server",
      approved_scope: '{"inboxOnly":true}',
      decided_at: 2,
      claimed_at: 3,
      invite_id: "e1e1e1e1",
    }),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
  expect(
    insertRequest({
      kind: "signup",
      id: "s-ttl",
      user_code: "AAAA-JJJJ",
      poll_token_hash: token(),
      requested_name: "gamma",
      requested_scope: "{}",
      expires_at: 10,
      created_at: 1,
      invite_ttl_days: 30,
    }),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
});

test("a request approved through an invite has no code and no deciding person; a manual one keeps both", () => {
  expect(insertInvite("f0f0f0f0")).toBe("no error");
  const signup = {
    kind: "signup",
    requested_name: "gamma",
    requested_scope: "{}",
    approved_name: "gamma",
    approved_scope: "{}",
    status: "approved",
    decided_at: 2,
    expires_at: 10,
    created_at: 1,
  };
  expect(
    insertRequest({
      ...signup,
      id: "auto",
      poll_token_hash: token(),
      invite_id: "f0f0f0f0",
    }),
  ).toBe("no error");
  expect(
    insertRequest({
      ...signup,
      id: "auto-with-code",
      user_code: "BBBB-CCCC",
      poll_token_hash: token(),
      invite_id: "f0f0f0f0",
    }),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
  expect(
    insertRequest({
      ...signup,
      id: "auto-with-owner",
      poll_token_hash: token(),
      invite_id: "f0f0f0f0",
      decided_by_actor_id: "hana",
    }),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
  expect(
    insertRequest({
      ...signup,
      id: "manual-no-code",
      poll_token_hash: token(),
      decided_by_actor_id: "hana",
    }),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
  expect(
    insertRequest({
      ...signup,
      id: "pending-through-invite",
      status: "pending",
      approved_name: null,
      approved_scope: null,
      decided_at: null,
      poll_token_hash: token(),
      invite_id: "f0f0f0f0",
    }),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
  expect(
    insertRequest({
      kind: "scope_edit",
      id: "auto-edit",
      status: "approved",
      poll_token_hash: token(),
      actor_id: "alpha",
      api_key_id: "k1",
      requested_scope: "{}",
      approved_scope: "{}",
      decided_at: 2,
      expires_at: 10,
      created_at: 1,
      invite_id: "f0f0f0f0",
    }),
  ).toBe("no error");
});
