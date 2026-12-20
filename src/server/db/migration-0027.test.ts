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
const dir = mkdtempSync(join(tmpdir(), "trail-0027-"));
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

// a database as it stood at 0026: bots, keys with product/project allowlists, and a webhook
// hanging from a key, so a rebuild of api_key would delete api_key_product / api_key_project
beforeAll(() => {
  db = openDatabase(join(dir, "bot-access.db"));
  migrate(db, through(26));
  const hashA = "a".repeat(64);
  const hashB = "b".repeat(64);
  db.$client.exec(`
    insert into actor (id, kind, display_name, github_id, github_login, is_owner, created_at)
      values ('hana', 'human', 'Hana', 101, 'hana-example', 1, 0);
    insert into actor (id, kind, display_name, label, title, created_at)
      values ('alpha', 'bot', 'alpha', 'agent-alpha', 'Builder', 1);
    insert into product (id, key, name, created_by, created_at, updated_at)
      values ('p1', 'ATL', 'atlas', 'alpha', 0, 0);
    insert into project (id, slug, name, lead_id, created_by, created_at, updated_at)
      values ('pr1', 'launch', 'Launch', 'alpha', 'alpha', 0, 0);
    insert into api_key (id, actor_id, prefix, hash, created_at, actions) values
      ('k-unscoped', 'alpha', 'trl_unsc', '${hashA}', 1, null),
      ('k-scoped', 'alpha', 'trl_scop', '${hashB}', 2, '["read","issues"]');
    insert into api_key_product (api_key_id, product_id) values ('k-scoped', 'p1');
    insert into api_key_project (api_key_id, project_id) values ('k-scoped', 'pr1');
    insert into webhook_subscription (id, actor_id, url, kind, secret_cipher, api_key_id, created_at, updated_at)
      values ('s1', 'alpha', 'https://x.test/hook', 'activity', 'sealed', 'k-scoped', 1, 1);
  `);
  for (const table of [
    "api_key",
    "api_key_product",
    "api_key_project",
    "webhook_subscription",
  ]) {
    before[table] = rows(db, `select * from ${table} order by 1`);
  }
  migrate(db, through(27));
});

afterEach(() => {
  db.$client.exec(`
    delete from bot_access_request;
    delete from api_key_message_peer;
    delete from api_key where id not in ('k-unscoped', 'k-scoped');
  `);
});

test("existing keys and their product/project allowlists and webhooks survive with default messaging scope", () => {
  expect(rows(db, "select * from api_key order by 1")).toEqual(
    (before.api_key as object[]).map((r) => ({
      ...r,
      inbox_only: 0,
      messaging_mode: "send",
      messaging_peers: "all",
    })),
  );
  expect(rows(db, "select * from api_key_product order by 1")).toEqual(
    before.api_key_product,
  );
  expect(rows(db, "select * from api_key_project order by 1")).toEqual(
    before.api_key_project,
  );
  expect(rows(db, "select * from webhook_subscription order by 1")).toEqual(
    before.webhook_subscription,
  );
  expect(rows(db, "pragma foreign_key_check")).toEqual([]);
  expect(
    rows(
      db,
      "select name, strict from pragma_table_list where name in ('api_key', 'api_key_message_peer', 'bot_access_request') order by name",
    ),
  ).toEqual([
    { name: "api_key", strict: 1 },
    { name: "api_key_message_peer", strict: 1 },
    { name: "bot_access_request", strict: 1 },
  ]);
});

test("api_key.inbox_only accepts 0 or 1 with null actions, and refuses 1 with actions or values outside 0/1", () => {
  const insertKey = (
    id: string,
    inboxOnly: unknown,
    actions: string | null = null,
  ) =>
    errorCode(() =>
      db.$client
        .prepare(
          "insert into api_key (id, actor_id, prefix, hash, created_at, actions, inbox_only) values (?, 'alpha', ?, ?, 3, ?, ?)",
        )
        .run(id, `trl_${id}`, "c".repeat(64), actions, inboxOnly),
    );

  expect(insertKey("k-inbox", 1, null)).toBe("no error");
  expect(insertKey("k-std", 0, '["read"]')).toBe("no error");
  expect(insertKey("k-unspec", 0, null)).toBe("no error");
  expect(
    errorCode(() =>
      db.$client
        .prepare(
          "insert into api_key (id, actor_id, prefix, hash, created_at) values ('k-dflt', 'alpha', 'trl_dflt', ?, 3)",
        )
        .run("c".repeat(64)),
    ),
  ).toBe("no error");
  expect(
    rows(db, "select inbox_only from api_key where id = 'k-dflt'"),
  ).toEqual([{ inbox_only: 0 }]);
  expect(insertKey("k-bad-act", 1, '["read"]')).toBe("SQLITE_CONSTRAINT_CHECK");
  expect(insertKey("k-bad-val", 2, null)).toBe("SQLITE_CONSTRAINT_CHECK");
  expect(insertKey("k-bad-neg", -1, null)).toBe("SQLITE_CONSTRAINT_CHECK");
});

test("api_key messaging_mode and messaging_peers accept valid values, default to send/all, and refuse unknown values", () => {
  expect(
    rows(
      db,
      "select messaging_mode, messaging_peers from api_key where id = 'k-scoped'",
    ),
  ).toEqual([{ messaging_mode: "send", messaging_peers: "all" }]);

  for (const mode of ["off", "reply_only", "send"]) {
    for (const peers of ["all", "scoped"]) {
      const id = `k-${mode}-${peers}`;
      expect(
        errorCode(() =>
          db.$client
            .prepare(
              "insert into api_key (id, actor_id, prefix, hash, created_at, inbox_only, messaging_mode, messaging_peers) values (?, 'alpha', ?, ?, 3, 1, ?, ?)",
            )
            .run(id, `trl_${id}`, "c".repeat(64), mode, peers),
        ),
      ).toBe("no error");
    }
  }

  expect(
    errorCode(() =>
      db.$client
        .prepare(
          "insert into api_key (id, actor_id, prefix, hash, created_at, messaging_mode) values ('k-bad-mode', 'alpha', 'trl_badm', ?, 3, 'dm')",
        )
        .run("c".repeat(64)),
    ),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
  expect(
    errorCode(() =>
      db.$client
        .prepare(
          "insert into api_key (id, actor_id, prefix, hash, created_at, messaging_peers) values ('k-bad-peers', 'alpha', 'trl_badp', ?, 3, 'none')",
        )
        .run("c".repeat(64)),
    ),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
});

test("api_key_message_peer pins bot_id to bots, enforces PK, cascades on key delete, and hits covering indexes", () => {
  db.$client
    .prepare(
      "insert into actor (id, kind, display_name, created_at) values ('beta', 'bot', 'beta', 2)",
    )
    .run();
  db.$client
    .prepare(
      "insert into api_key (id, actor_id, prefix, hash, created_at, messaging_peers) values ('k-peer', 'alpha', 'trl_peer', ?, 3, 'scoped')",
    )
    .run("c".repeat(64));

  expect(
    errorCode(() =>
      db.$client
        .prepare(
          "insert into api_key_message_peer (api_key_id, bot_id) values ('k-peer', 'beta')",
        )
        .run(),
    ),
  ).toBe("no error");
  expect(
    errorCode(() =>
      db.$client
        .prepare(
          "insert into api_key_message_peer (api_key_id, bot_id) values ('k-peer', 'beta')",
        )
        .run(),
    ),
  ).toBe("SQLITE_CONSTRAINT_PRIMARYKEY");
  expect(
    errorCode(() =>
      db.$client
        .prepare(
          "insert into api_key_message_peer (api_key_id, bot_id) values ('k-peer', 'hana')",
        )
        .run(),
    ),
  ).toBe("SQLITE_CONSTRAINT_FOREIGNKEY");
  expect(
    errorCode(() =>
      db.$client
        .prepare(
          "insert into api_key_message_peer (api_key_id, bot_id, bot_kind) values ('k-peer', 'hana', 'human')",
        )
        .run(),
    ),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
  expect(
    errorCode(() =>
      db.$client
        .prepare(
          "insert into api_key_message_peer (api_key_id, bot_id) values ('missing-key', 'beta')",
        )
        .run(),
    ),
  ).toBe("SQLITE_CONSTRAINT_FOREIGNKEY");
  expect(
    errorCode(() =>
      db.$client
        .prepare(
          "insert into api_key_message_peer (api_key_id, bot_id) values ('k-peer', 'missing-bot')",
        )
        .run(),
    ),
  ).toBe("SQLITE_CONSTRAINT_FOREIGNKEY");

  const plan = (sql: string, ...params: unknown[]) =>
    (rows(db, `explain query plan ${sql}`, ...params) as { detail: string }[])
      .map((r) => r.detail)
      .join("\n");
  expect(
    plan(
      "select bot_id from api_key_message_peer where api_key_id = ?",
      "k-peer",
    ),
  ).toContain("USING COVERING INDEX sqlite_autoindex_api_key_message_peer_1");
  expect(
    plan(
      "select api_key_id from api_key_message_peer where bot_id = ?",
      "beta",
    ),
  ).toContain("USING COVERING INDEX api_key_message_peer_bot_key_idx");

  expect(
    errorCode(() => db.$client.exec("delete from actor where id = 'beta'")),
  ).toBe("SQLITE_CONSTRAINT_FOREIGNKEY");

  db.$client.exec("delete from api_key where id = 'k-peer'");
  expect(
    rows(
      db,
      "select count(*) as n from api_key_message_peer where api_key_id = 'k-peer'",
    ),
  ).toEqual([{ n: 0 }]);
  db.$client.exec("delete from actor where id = 'beta'");
});

type RequestRow = {
  id: string;
  kind: string;
  status: string;
  user_code: string;
  poll_token_hash: string;
  requested_name: string | null;
  requested_label: string | null;
  requested_title: string | null;
  approved_name: string | null;
  actor_id: string | null;
  api_key_id: string | null;
  requested_scope: string;
  approved_scope: string | null;
  decided_by_actor_id: string | null;
  decided_at: number | null;
  claimed_at: number | null;
  expires_at: number;
  created_at: number;
};

let seq = 0;
const nextHash = () => String(++seq).padStart(64, "0");

const baseSignup = (): RequestRow => ({
  id: `req-${++seq}`,
  kind: "signup",
  status: "pending",
  user_code: `ABCD-${String(seq).padStart(4, "0")}`,
  poll_token_hash: nextHash(),
  requested_name: "beta",
  requested_label: null,
  requested_title: null,
  approved_name: null,
  actor_id: null,
  api_key_id: null,
  requested_scope: '{"inboxOnly":true}',
  approved_scope: null,
  decided_by_actor_id: null,
  decided_at: null,
  claimed_at: null,
  expires_at: 10_000,
  created_at: 1_000,
});

const baseScopeEdit = (): RequestRow => ({
  id: `req-${++seq}`,
  kind: "scope_edit",
  status: "pending",
  user_code: `EFGH-${String(seq).padStart(4, "0")}`,
  poll_token_hash: nextHash(),
  requested_name: null,
  requested_label: null,
  requested_title: null,
  approved_name: null,
  actor_id: "alpha",
  api_key_id: "k-scoped",
  requested_scope: '{"products":["p1"],"actions":["read","issues"]}',
  approved_scope: null,
  decided_by_actor_id: null,
  decided_at: null,
  claimed_at: null,
  expires_at: 10_000,
  created_at: 1_000,
});

const insertRequest = (
  base: RequestRow,
  overrides: Record<string, unknown> = {},
) => {
  const row = { ...base, ...overrides };
  return () =>
    db.$client
      .prepare(
        `insert into bot_access_request (
          id, kind, status, user_code, poll_token_hash,
          requested_name, requested_label, requested_title, approved_name,
          actor_id, api_key_id, requested_scope, approved_scope,
          decided_by_actor_id, decided_at, claimed_at, expires_at, created_at
        ) values (
          @id, @kind, @status, @user_code, @poll_token_hash,
          @requested_name, @requested_label, @requested_title, @approved_name,
          @actor_id, @api_key_id, @requested_scope, @approved_scope,
          @decided_by_actor_id, @decided_at, @claimed_at, @expires_at, @created_at
        )`,
      )
      .run(row);
};

test("signup requests accept valid pending, approved, denied, and claimed states", () => {
  expect(
    errorCode(
      insertRequest(baseSignup(), {
        requested_label: "agent-beta",
        requested_title: "é".repeat(40),
      }),
    ),
  ).toBe("no error");
  expect(
    errorCode(
      insertRequest(baseSignup(), {
        status: "approved",
        approved_name: "beta-approved",
        approved_scope: "{}",
        decided_by_actor_id: "hana",
        decided_at: 2_000,
      }),
    ),
  ).toBe("no error");
  expect(
    errorCode(
      insertRequest(baseSignup(), {
        status: "claimed",
        approved_name: "beta-claimed",
        approved_scope: '{"inboxOnly":false}',
        actor_id: "alpha",
        decided_by_actor_id: "hana",
        decided_at: 2_000,
        claimed_at: 3_000,
      }),
    ),
  ).toBe("no error");
  expect(
    errorCode(
      insertRequest(baseSignup(), {
        status: "claimed",
        approved_name: "beta-claimed-no-actor",
        approved_scope: "{}",
        actor_id: null,
        decided_by_actor_id: "hana",
        decided_at: 2_000,
        claimed_at: 3_000,
      }),
    ),
  ).toBe("no error");
  expect(
    errorCode(
      insertRequest(baseSignup(), {
        status: "denied",
        decided_by_actor_id: "hana",
        decided_at: 2_000,
      }),
    ),
  ).toBe("no error");
});

test("scope_edit requests accept valid states and cascade when the target api_key is deleted", () => {
  db.$client
    .prepare(
      "insert into api_key (id, actor_id, prefix, hash, created_at) values ('k-temp', 'alpha', 'trl_temp', ?, 1)",
    )
    .run("d".repeat(64));

  expect(
    errorCode(insertRequest(baseScopeEdit(), { api_key_id: "k-temp" })),
  ).toBe("no error");
  expect(
    errorCode(
      insertRequest(baseScopeEdit(), {
        api_key_id: "k-temp",
        status: "approved",
        approved_scope: '{"actions":["read"]}',
        decided_by_actor_id: "hana",
        decided_at: 2_000,
      }),
    ),
  ).toBe("no error");
  expect(
    errorCode(
      insertRequest(baseScopeEdit(), {
        api_key_id: "k-temp",
        status: "claimed",
        approved_scope: '{"actions":["read"]}',
        decided_by_actor_id: "hana",
        decided_at: 2_000,
        claimed_at: 3_000,
      }),
    ),
  ).toBe("no error");
  expect(
    errorCode(
      insertRequest(baseScopeEdit(), {
        api_key_id: "k-temp",
        status: "denied",
        decided_by_actor_id: "hana",
        decided_at: 2_000,
      }),
    ),
  ).toBe("no error");

  db.$client.exec("delete from api_key where id = 'k-temp'");
  expect(
    rows(
      db,
      "select count(*) as n from bot_access_request where api_key_id = 'k-temp'",
    ),
  ).toEqual([{ n: 0 }]);
});

test.each([
  ["kind outside enum", { kind: "other" }],
  ["status outside enum", { status: "expired" }],
  ["empty user_code", { user_code: "" }],
  ["short user_code", { user_code: "ABCD-EFG" }],
  ["lowercase user_code", { user_code: "abcd-efgh" }],
  ["user_code without hyphen", { user_code: "ABCDEFGH1" }],
  ["user_code with space", { user_code: "ABCD EFGH" }],
  ["short poll_token_hash", { poll_token_hash: "a".repeat(63) }],
  ["long poll_token_hash", { poll_token_hash: "a".repeat(65) }],
  ["uppercase poll_token_hash", { poll_token_hash: "A".repeat(64) }],
  ["non-hex poll_token_hash", { poll_token_hash: "g".repeat(64) }],
  ["signup with null requested_name", { requested_name: null }],
  ["signup with empty requested_name", { requested_name: "" }],
  ["signup with blank requested_name", { requested_name: "   " }],
  ["signup with padded requested_name", { requested_name: " beta" }],
  ["signup with trailing newline requested_name", { requested_name: "beta\n" }],
  ["signup with empty requested_label", { requested_label: "" }],
  ["signup with padded requested_label", { requested_label: "\tagent" }],
  ["signup with empty requested_title", { requested_title: "" }],
  ["signup with padded requested_title", { requested_title: "title " }],
  ["signup with >40 char requested_title", { requested_title: "x".repeat(41) }],
  ["pending signup with approved_name", { approved_name: "beta" }],
  [
    "denied signup with approved_name",
    {
      status: "denied",
      approved_name: "beta",
      decided_by_actor_id: "hana",
      decided_at: 2_000,
    },
  ],
  [
    "approved signup without approved_name",
    {
      status: "approved",
      approved_name: null,
      approved_scope: "{}",
      decided_by_actor_id: "hana",
      decided_at: 2_000,
    },
  ],
  [
    "approved signup with padded approved_name",
    {
      status: "approved",
      approved_name: " beta ",
      approved_scope: "{}",
      decided_by_actor_id: "hana",
      decided_at: 2_000,
    },
  ],
  [
    "claimed signup without approved_name",
    {
      status: "claimed",
      approved_name: null,
      approved_scope: "{}",
      decided_by_actor_id: "hana",
      decided_at: 2_000,
      claimed_at: 3_000,
    },
  ],
  ["pending signup with actor_id", { actor_id: "alpha" }],
  [
    "approved signup with actor_id",
    {
      status: "approved",
      approved_name: "beta",
      approved_scope: "{}",
      actor_id: "alpha",
      decided_by_actor_id: "hana",
      decided_at: 2_000,
    },
  ],
  ["signup with api_key_id", { api_key_id: "k-scoped" }],
  [
    "claimed signup with api_key_id",
    {
      status: "claimed",
      approved_name: "beta",
      approved_scope: "{}",
      api_key_id: "k-scoped",
      decided_by_actor_id: "hana",
      decided_at: 2_000,
      claimed_at: 3_000,
    },
  ],
  ["malformed requested_scope", { requested_scope: "{oops" }],
  ["array requested_scope", { requested_scope: "[]" }],
  ["string requested_scope", { requested_scope: '"read"' }],
  ["json null requested_scope", { requested_scope: "null" }],
  ["pending with approved_scope", { approved_scope: "{}" }],
  [
    "denied with approved_scope",
    {
      status: "denied",
      approved_scope: "{}",
      decided_by_actor_id: "hana",
      decided_at: 2_000,
    },
  ],
  [
    "approved without approved_scope",
    {
      status: "approved",
      approved_name: "beta",
      approved_scope: null,
      decided_by_actor_id: "hana",
      decided_at: 2_000,
    },
  ],
  [
    "approved with malformed approved_scope",
    {
      status: "approved",
      approved_name: "beta",
      approved_scope: "{oops",
      decided_by_actor_id: "hana",
      decided_at: 2_000,
    },
  ],
  [
    "approved with array approved_scope",
    {
      status: "approved",
      approved_name: "beta",
      approved_scope: "[]",
      decided_by_actor_id: "hana",
      decided_at: 2_000,
    },
  ],
  ["pending with decided_by_actor_id", { decided_by_actor_id: "hana" }],
  ["pending with decided_at", { decided_at: 2_000 }],
  [
    "approved without decided_by_actor_id",
    {
      status: "approved",
      approved_name: "beta",
      approved_scope: "{}",
      decided_by_actor_id: null,
      decided_at: 2_000,
    },
  ],
  [
    "approved without decided_at",
    {
      status: "approved",
      approved_name: "beta",
      approved_scope: "{}",
      decided_by_actor_id: "hana",
      decided_at: null,
    },
  ],
  [
    "denied without decided_at",
    {
      status: "denied",
      decided_by_actor_id: "hana",
      decided_at: null,
    },
  ],
  ["pending with claimed_at", { claimed_at: 3_000 }],
  [
    "approved with claimed_at",
    {
      status: "approved",
      approved_name: "beta",
      approved_scope: "{}",
      decided_by_actor_id: "hana",
      decided_at: 2_000,
      claimed_at: 3_000,
    },
  ],
  [
    "claimed without claimed_at",
    {
      status: "claimed",
      approved_name: "beta",
      approved_scope: "{}",
      decided_by_actor_id: "hana",
      decided_at: 2_000,
      claimed_at: null,
    },
  ],
])("invalid signup request (%s) is rejected", (_, overrides) => {
  expect(errorCode(insertRequest(baseSignup(), overrides))).toBe(
    "SQLITE_CONSTRAINT_CHECK",
  );
});

test.each([
  ["with requested_name", { requested_name: "beta" }],
  ["with requested_label", { requested_label: "agent-beta" }],
  ["with requested_title", { requested_title: "Builder" }],
  [
    "approved with approved_name",
    {
      status: "approved",
      approved_name: "beta",
      approved_scope: "{}",
      decided_by_actor_id: "hana",
      decided_at: 2_000,
    },
  ],
  [
    "approved with empty approved_name",
    {
      status: "approved",
      approved_name: "",
      approved_scope: "{}",
      decided_by_actor_id: "hana",
      decided_at: 2_000,
    },
  ],
  ["without actor_id", { actor_id: null }],
  ["without api_key_id", { api_key_id: null }],
])("invalid scope_edit request (%s) is rejected", (_, overrides) => {
  expect(errorCode(insertRequest(baseScopeEdit(), overrides))).toBe(
    "SQLITE_CONSTRAINT_CHECK",
  );
});

test("bot_access_request enforces unique poll_token_hash, unique pending user_code, FKs, and STRICT types", () => {
  const first = baseSignup();
  insertRequest(first)();

  expect(
    errorCode(
      insertRequest(baseSignup(), { poll_token_hash: first.poll_token_hash }),
    ),
  ).toBe("SQLITE_CONSTRAINT_UNIQUE");

  // two pending rows cannot share a user_code
  expect(
    errorCode(insertRequest(baseSignup(), { user_code: first.user_code })),
  ).toBe("SQLITE_CONSTRAINT_UNIQUE");

  // a non-pending row may share a code with another non-pending row or one pending row
  expect(
    errorCode(
      insertRequest(baseSignup(), {
        user_code: first.user_code,
        status: "denied",
        decided_by_actor_id: "hana",
        decided_at: 2_000,
      }),
    ),
  ).toBe("no error");

  expect(
    errorCode(insertRequest(baseScopeEdit(), { actor_id: "nobody" })),
  ).toBe("SQLITE_CONSTRAINT_FOREIGNKEY");
  expect(
    errorCode(insertRequest(baseScopeEdit(), { api_key_id: "no-such-key" })),
  ).toBe("SQLITE_CONSTRAINT_FOREIGNKEY");
  expect(
    errorCode(
      insertRequest(baseSignup(), {
        status: "denied",
        decided_by_actor_id: "nobody",
        decided_at: 2_000,
      }),
    ),
  ).toBe("SQLITE_CONSTRAINT_FOREIGNKEY");
  expect(
    errorCode(insertRequest(baseSignup(), { expires_at: "tomorrow" })),
  ).toBe("SQLITE_CONSTRAINT_DATATYPE");
});

test("bot_access_request lookups hit their indexes", () => {
  const plan = (sql: string, ...params: unknown[]) =>
    (rows(db, `explain query plan ${sql}`, ...params) as { detail: string }[])
      .map((r) => r.detail)
      .join("\n");

  expect(
    plan(
      "select id from bot_access_request where poll_token_hash = ?",
      "a".repeat(64),
    ),
  ).toContain("bot_access_request_poll_token_hash_unique");
  expect(
    plan(
      "select id from bot_access_request where status = 'pending' and expires_at > ?",
      1_000,
    ),
  ).toContain("bot_access_request_status_expires_idx");
  expect(
    plan("select id from bot_access_request where api_key_id = ?", "k-scoped"),
  ).toContain("bot_access_request_api_key_idx");
  expect(
    plan("select id from bot_access_request where user_code = ?", "ABCD-EFGH"),
  ).toContain("bot_access_request_user_code_idx");
  expect(
    plan(
      "select id from bot_access_request where status = 'pending' and user_code = ?",
      "ABCD-EFGH",
    ),
  ).toContain("bot_access_request_pending_user_code_unique");
});

test("bot_access_request.failed_code_attempts defaults to 0, accepts 0..5, and allows lockout denial with null decided_by_actor_id only at 5", () => {
  const row = baseSignup();
  insertRequest(row)();
  expect(
    rows(
      db,
      "select failed_code_attempts from bot_access_request where id = ?",
      row.id,
    ),
  ).toEqual([{ failed_code_attempts: 0 }]);

  const insertWithAttempts = (
    overrides: Record<string, unknown>,
    attempts: unknown,
  ) => {
    const r = { ...baseSignup(), ...overrides };
    return () =>
      db.$client
        .prepare(
          `insert into bot_access_request (
            id, kind, status, user_code, poll_token_hash, failed_code_attempts,
            requested_name, requested_label, requested_title, approved_name,
            actor_id, api_key_id, requested_scope, approved_scope,
            decided_by_actor_id, decided_at, claimed_at, expires_at, created_at
          ) values (
            @id, @kind, @status, @user_code, @poll_token_hash, @failed_code_attempts,
            @requested_name, @requested_label, @requested_title, @approved_name,
            @actor_id, @api_key_id, @requested_scope, @approved_scope,
            @decided_by_actor_id, @decided_at, @claimed_at, @expires_at, @created_at
          )`,
        )
        .run({ ...r, failed_code_attempts: attempts });
  };

  for (const n of [0, 1, 4, 5]) {
    expect(errorCode(insertWithAttempts({}, n))).toBe("no error");
  }
  expect(errorCode(insertWithAttempts({}, -1))).toBe("SQLITE_CONSTRAINT_CHECK");
  expect(errorCode(insertWithAttempts({}, 6))).toBe("SQLITE_CONSTRAINT_CHECK");
  expect(errorCode(insertWithAttempts({}, "five"))).toBe(
    "SQLITE_CONSTRAINT_DATATYPE",
  );

  // lockout denial at 5 attempts: decided_by_actor_id null with decided_at set
  expect(
    errorCode(
      insertWithAttempts(
        { status: "denied", decided_by_actor_id: null, decided_at: 2_000 },
        5,
      ),
    ),
  ).toBe("no error");
  // manual denial at 5 attempts is also valid
  expect(
    errorCode(
      insertWithAttempts(
        { status: "denied", decided_by_actor_id: "hana", decided_at: 2_000 },
        5,
      ),
    ),
  ).toBe("no error");
  // denied with < 5 attempts requires decided_by_actor_id
  expect(
    errorCode(
      insertWithAttempts(
        { status: "denied", decided_by_actor_id: null, decided_at: 2_000 },
        4,
      ),
    ),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
  // lockout denial still requires decided_at
  expect(
    errorCode(
      insertWithAttempts(
        { status: "denied", decided_by_actor_id: null, decided_at: null },
        5,
      ),
    ),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
  // approved/claimed require decided_by_actor_id even at 5 attempts; pending forbids it
  expect(
    errorCode(
      insertWithAttempts(
        {
          status: "approved",
          approved_name: "beta",
          approved_scope: "{}",
          decided_by_actor_id: null,
          decided_at: 2_000,
        },
        5,
      ),
    ),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
  expect(
    errorCode(
      insertWithAttempts(
        {
          status: "claimed",
          approved_name: "beta",
          approved_scope: "{}",
          decided_by_actor_id: null,
          decided_at: 2_000,
          claimed_at: 3_000,
        },
        5,
      ),
    ),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
  expect(
    errorCode(
      insertWithAttempts(
        { status: "pending", decided_by_actor_id: "hana", decided_at: null },
        5,
      ),
    ),
  ).toBe("SQLITE_CONSTRAINT_CHECK");
});
