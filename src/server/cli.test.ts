import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, expect, test } from "vitest";
import {
  storeGitHubEmail,
  syncActor,
  syncEmailActor,
} from "./auth/identity.js";
import { runCli } from "./cli.js";
import { migrate, openDatabase } from "./db/client.js";
import {
  actor,
  apiKey,
  invite,
  product,
  productKeyAlias,
  project,
  projectProduct,
  webhookSubscription,
} from "./db/schema.js";
import type { EventBus } from "./events/bus.js";
import {
  approveBotAccessRequest,
  createBotAccessSignupRequest,
  createServerInviteRequest,
  pollBotAccessRequest,
} from "./service/bot-access.js";
import {
  createBot,
  createHuman,
  listKeys,
  resolveKey,
} from "./service/keys.js";
import { createMessaging } from "./service/messages.js";
import { photoUrlOf, readActorPhoto, setActorPhoto } from "./service/photos.js";
import { OTHER_PNG, PNG, pngOfSize, TEXT, WEBP } from "./test-images.js";

const dir = mkdtempSync(join(tmpdir(), "trail-cli-"));
const DATABASE_PATH = join(dir, "trail.db");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
// as the server or `pnpm db:migrate` would leave it; the CLI never creates the file
const created = openDatabase(DATABASE_PATH);
migrate(created);
created.$client.close();

function runAt(path: string, argv: string[]) {
  let stdout = "";
  let stderr = "";
  const code = runCli(argv, {
    stdout: { write: (s: string) => (stdout += s) },
    stderr: { write: (s: string) => (stderr += s) },
    env: { DATABASE_PATH: path },
  });
  return { code, stdout, stderr };
}

const run = (...argv: string[]) => runAt(DATABASE_PATH, argv);

function withDb<T>(fn: (db: ReturnType<typeof openDatabase>) => T): T {
  const db = openDatabase(DATABASE_PATH);
  try {
    return fn(db);
  } finally {
    db.$client.close();
  }
}

function createdKey(stdout: string): string {
  const key = /^key\s+(\S+)$/m.exec(stdout)?.[1];
  if (!key) throw new Error(`no key line in ${JSON.stringify(stdout)}`);
  return key;
}

test("bot create prints the bot's id and a key that resolves to it", () => {
  const { code, stdout, stderr } = run("bot", "create", "builder");
  expect(code).toBe(0);
  const id = /^actor\s+(\S+)$/m.exec(stdout)?.[1];
  const bot = withDb((db) => resolveKey(db, createdKey(stdout)));
  expect(bot).toMatchObject({ id, kind: "bot", displayName: "builder" });
  expect(stderr).toMatch(/can't be shown again/);
});

test.each([
  ["the prefix", (key: string) => key.slice(6, 14)],
  ["the full key", (key: string) => key],
  ["trail_<prefix>_", (key: string) => key.slice(0, 15)],
])("key revoke by %s stops the key resolving", (form, cut) => {
  const key = createdKey(run("bot", "create", `revoked by ${form}`).stdout);
  const { code, stdout } = run("key", "revoke", cut(key));
  expect(code).toBe(0);
  expect(stdout).toContain(`revoked trail_${key.slice(6, 14)}`);
  expect(withDb((db) => resolveKey(db, key))).toBeNull();
});

/** A webhook row of the bot's, recording the key with `recorded`'s prefix or none. */
function webhookOf(
  actorId: string,
  recorded: string | null,
  kind: "activity" | "inbox",
  url: string,
  /** an explicit id or age, to pin the order a revoke lists webhooks in */
  extra: { id?: string; createdAt?: Date } = {},
) {
  return withDb((db) => {
    const apiKeyId =
      recorded === null
        ? null
        : db
            .select({ id: apiKey.id })
            .from(apiKey)
            .where(eq(apiKey.prefix, recorded.slice(6, 14)))
            .get()?.id;
    return db
      .insert(webhookSubscription)
      .values({
        actorId,
        url,
        kind,
        secretCipher: "sealed",
        apiKeyId,
        ...extra,
      })
      .returning({ id: webhookSubscription.id })
      .get().id;
  });
}

const actorOf = (stdout: string) =>
  /^actor\s+(\S+)$/m.exec(stdout)?.[1] as string;

/** The stderr line on moving a stopped webhook; it names the read action when an activity webhook is among them. */
const moveHint = (activity: boolean) =>
  `trail: to move a webhook to another key, call update_webhook (PATCH /api/v1/webhooks/{id}) or rotate_webhook_secret with that key${activity ? ", which needs the read action for an activity webhook" : ""} (the key checked becomes the one that last changed the webhook)\n`;
const mintFirst = (command: string) =>
  `trail: this bot has no live key left: mint one first with \`${command}\`\n`;

test("key revoke prints a line per webhook the key recorded, by URL origin, and on stderr how to move them", () => {
  const made = run("bot", "create", "revoke lists", "--label", "lister");
  const key = createdKey(made.stdout);
  const bot = actorOf(made.stdout);
  run("key", "create", "lister");
  const activity = webhookOf(
    bot,
    key,
    "activity",
    "https://hooks.example.com/a?token=s3cret",
  );
  const inbox = webhookOf(
    bot,
    key,
    "inbox",
    "https://inbox.example.com:8443/b/c",
  );
  const { code, stdout, stderr } = run("key", "revoke", key.slice(6, 14));
  expect(code).toBe(0);
  const lines = stdout.split("\n");
  expect(lines[0]).toMatch(
    new RegExp(`^revoked trail_${key.slice(6, 14)} \\(actor ${bot}\\) at `),
  );
  expect(lines.slice(1).toSorted()).toEqual(
    [
      "",
      `stopped webhook ${activity} (activity) to https://hooks.example.com`,
      `stopped webhook ${inbox} (inbox) to https://inbox.example.com:8443`,
    ].toSorted(),
  );
  expect(stderr).toBe(moveHint(true));
});

test("key revoke that stops only inbox webhooks gives the move hint without the read action", () => {
  const made = run("bot", "create", "revoke inbox only", "--label", "inboxer");
  const key = createdKey(made.stdout);
  webhookOf(actorOf(made.stdout), key, "inbox", "https://in.example.com/x");
  run("key", "create", "inboxer", "--actions", "issues");
  const { code, stderr } = run("key", "revoke", key.slice(6, 14));
  expect(code).toBe(0);
  expect(stderr).toBe(moveHint(false));
});

test("key revoke of a bot's last live key lists its webhooks recording no key and says to mint a key first", () => {
  const made = run("bot", "create", "revoke last", "--label", "last-one");
  const key = createdKey(made.stdout);
  const bot = actorOf(made.stdout);
  const hook = webhookOf(bot, null, "activity", "https://last.example.com/x");
  const { code, stdout, stderr } = run("key", "revoke", key.slice(6, 14));
  expect(code).toBe(0);
  expect(stdout.split("\n").slice(1)).toEqual([
    `stopped webhook ${hook} (activity) to https://last.example.com`,
    "",
  ]);
  expect(stderr).toBe(mintFirst("trail key create last-one") + moveHint(true));
});

test("key revoke of a bot's last scoped key says to mint one with the same scope flags, which mint a like-for-like key", () => {
  const made = run(
    "bot",
    "create",
    "revoke last scoped",
    "--label",
    "last-scoped",
    "--products",
    "BTA,ATL",
    "--projects",
    "recon",
    "--actions",
    "issues,read",
  );
  const key = createdKey(made.stdout);
  webhookOf(actorOf(made.stdout), key, "activity", "https://ls.example.com");
  const { code, stderr } = run("key", "revoke", key.slice(6, 14));
  expect(code).toBe(0);
  const command =
    "trail key create last-scoped --products ATL,BTA --projects recon --actions read,issues";
  expect(stderr).toBe(mintFirst(command) + moveHint(true));
  const minted = run(...command.split(" ").slice(1));
  expect(minted.code).toBe(0);
  expect(scopeOf(createdKey(minted.stdout))).toEqual(scopeOf(key));
});

test("key revoke of a bot's last messaging-narrowed key says to mint one with the same messaging flags, which mint a like-for-like key", () => {
  const hintpeerId = actorOf(run("bot", "create", "hintpeer").stdout);
  const made = run(
    "bot",
    "create",
    "revoke last msg",
    "--label",
    "msg-scoped",
    "--products",
    "BTA",
    "--messaging-mode",
    "reply_only",
    "--messaging-peers",
    "scoped",
    "--messaging-bots",
    "hintpeer",
  );
  const key = createdKey(made.stdout);
  webhookOf(actorOf(made.stdout), key, "activity", "https://lm.example.com");
  const { code, stderr } = run("key", "revoke", key.slice(6, 14));
  expect(code).toBe(0);
  const command = `trail key create msg-scoped --products BTA --messaging-mode reply_only --messaging-peers scoped --messaging-bots ${hintpeerId}`;
  expect(stderr).toBe(mintFirst(command) + moveHint(true));
  const minted = run(...command.split(" ").slice(1));
  expect(minted.code).toBe(0);
  expect(scopeOf(createdKey(minted.stdout))).toEqual(scopeOf(key));
});

test("an inbox-only key mints from the CLI, reads as inbox only, and its revoke hint re-mints it like for like", () => {
  const peerId = actorOf(run("bot", "create", "Silent Inbox Peer").stdout);
  const made = run(
    "bot",
    "create",
    "inbox only mint",
    "--label",
    "inbox-mint",
    "--inbox-only",
    "--messaging-peers",
    "scoped",
    "--messaging-bots",
    "Silent Inbox Peer",
  );
  expect(made.code).toBe(0);
  expect(made.stdout).toMatch(
    /\nscope {2}inbox only; messaging send\/scoped\+Silent Inbox Peer\n$/,
  );
  const key = createdKey(made.stdout);
  expect(scopeOf(key)).toEqual({
    products: [],
    projects: [],
    actions: [],
    inboxOnly: true,
    messaging: { mode: "send", peers: "scoped", bots: ["Silent Inbox Peer"] },
  });

  const listed = run("key", "list");
  expect(listed.code).toBe(0);
  const row = listed.stdout
    .split("\n")
    .find((line) => line.startsWith(key.slice(6, 14)));
  expect(row).toContain("inbox only");
  expect(row).toContain("send/scoped+Silent Inbox Peer");

  const mixed = run(
    "key",
    "create",
    "inbox-mint",
    "--inbox-only",
    "--products",
    "BTA",
  );
  expect(mixed.code).toBe(2);
  expect(mixed.stderr).toMatch(
    /^trail: an inbox-only key takes no products, projects or actions/,
  );

  // a person may share the peer's name; the hint must still name the bot
  withDb((db) => createHuman(db, { displayName: "Silent Inbox Peer" }));
  webhookOf(actorOf(made.stdout), key, "inbox", "https://im.example.com");
  const { code, stderr } = run("key", "revoke", key.slice(6, 14));
  expect(code).toBe(0);
  const command = `trail key create inbox-mint --inbox-only --messaging-peers scoped --messaging-bots ${peerId}`;
  expect(stderr).toBe(mintFirst(command) + moveHint(false));
  const minted = run(...command.split(" ").slice(1));
  expect(minted.code).toBe(0);
  const replacement = createdKey(minted.stdout);
  expect(scopeOf(replacement)).toEqual(scopeOf(key));

  // key scope on an inbox-only key is a plain failure, adds or not
  for (const flag of ["--add-product", "--remove-product"]) {
    const edit = run("key", "scope", replacement.slice(6, 14), flag, "BTA");
    expect(edit.code).toBe(1);
    expect(edit.stderr).toMatch(/^trail: this key is inbox-only/);
    expect(edit.stderr).not.toMatch(/\nUsage:/);
  }
});

test("key revoke leaving live keys none of which can read says an activity webhook needs a key with the read action, and not to mint first", () => {
  const made = run("bot", "create", "revoke unread", "--label", "unread-left");
  const key = createdKey(made.stdout);
  const bot = actorOf(made.stdout);
  run("key", "create", "unread-left", "--actions", "issues");
  const hook = webhookOf(bot, null, "activity", "https://ur.example.com/x");
  const { code, stdout, stderr } = run("key", "revoke", key.slice(6, 14));
  expect(code).toBe(0);
  expect(stdout.split("\n").slice(1)).toEqual([
    `stopped webhook ${hook} (activity) to https://ur.example.com`,
    "",
  ]);
  expect(stderr).toBe(
    "trail: none of this bot's live keys has the read action, and moving an activity webhook needs one\n" +
      moveHint(true),
  );
});

test("key revoke that stops no webhook prints only the revoked line", () => {
  const made = run("bot", "create", "revoke quiet");
  const key = createdKey(made.stdout);
  webhookOf(actorOf(made.stdout), null, "activity", "https://q.example.com");
  run("key", "create", actorOf(made.stdout));
  const { code, stdout, stderr } = run("key", "revoke", key.slice(6, 14));
  expect(code).toBe(0);
  expect(stdout).toMatch(/^revoked trail_[0-9a-f]{8} \(actor \S+\) at \S+\n$/);
  expect(stderr).toBe("");
});

test("key revoke lists the stopped webhooks oldest first, whatever their ids and the order they were inserted in", () => {
  const made = run("bot", "create", "revoke order", "--label", "orderly");
  const key = createdKey(made.stdout);
  const bot = actorOf(made.stdout);
  const at = (year: number) => new Date(Date.UTC(year, 0, 1));
  // the oldest has the largest id and the newest the smallest; one records the key, two record none
  webhookOf(bot, null, "activity", "https://new.example.com", {
    id: "order-a",
    createdAt: at(2022),
  });
  webhookOf(bot, key, "inbox", "https://old.example.com", {
    id: "order-z",
    createdAt: at(2020),
  });
  webhookOf(bot, null, "activity", "https://mid.example.com", {
    id: "order-m",
    createdAt: at(2021),
  });
  const { stdout } = run("key", "revoke", key.slice(6, 14));
  expect(stdout.split("\n").slice(1)).toEqual([
    "stopped webhook order-z (inbox) to https://old.example.com",
    "stopped webhook order-m (activity) to https://mid.example.com",
    "stopped webhook order-a (activity) to https://new.example.com",
    "",
  ]);
});

test("key revoke prints a webhook's origin without the credentials in its URL", () => {
  const made = run("bot", "create", "revoke userinfo", "--label", "userinfo");
  const key = createdKey(made.stdout);
  const hook = webhookOf(
    actorOf(made.stdout),
    key,
    "inbox",
    "https://hookuser:hookpass@creds.example.com/c?token=s3cret",
  );
  run("key", "create", "userinfo");
  const { stdout, stderr } = run("key", "revoke", key.slice(6, 14));
  expect(stdout.split("\n").slice(1)).toEqual([
    `stopped webhook ${hook} (inbox) to https://creds.example.com`,
    "",
  ]);
  expect(stdout + stderr).not.toMatch(/hookuser|hookpass|s3cret/);
});

test("key revoke of a bot's last key, with no webhook to stop, prints only the revoked line", () => {
  const made = run("bot", "create", "revoke bare", "--label", "bare-last");
  const key = createdKey(made.stdout);
  const { code, stdout, stderr } = run("key", "revoke", key.slice(6, 14));
  expect(code).toBe(0);
  expect(stdout).toMatch(/^revoked trail_[0-9a-f]{8} \(actor \S+\) at \S+\n$/);
  expect(stderr).toBe("");
});

test("key revoke of a key already revoked prints the first revoke's time and stops nothing more", () => {
  const made = run("bot", "create", "revoke twice", "--label", "twice");
  const key = createdKey(made.stdout);
  webhookOf(actorOf(made.stdout), key, "activity", "https://twice.example.com");
  const first = run("key", "revoke", key.slice(6, 14));
  expect(first.stdout.split("\n")).toHaveLength(3);
  expect(first.stderr).not.toBe("");
  const again = run("key", "revoke", key.slice(6, 14));
  expect(again.code).toBe(0);
  expect(again.stdout).toBe(`${first.stdout.split("\n")[0]}\n`);
  expect(again.stderr).toBe("");
});

test("key revoke of the last of several keys mints the hint from that key's scope and the bot's label, not the first key's", () => {
  const made = run("bot", "create", "revoke several", "--label", "several");
  const first = createdKey(made.stdout);
  const second = createdKey(
    run("key", "create", "several", "--actions", "issues,read").stdout,
  );
  const hook = webhookOf(
    actorOf(made.stdout),
    null,
    "activity",
    "https://several.example.com",
  );
  // the other key can read, so the webhook recording no key still has a sender
  const early = run("key", "revoke", first.slice(6, 14));
  expect(early.stdout.split("\n")).toHaveLength(2);
  expect(early.stderr).toBe("");
  const last = run("key", "revoke", second.slice(6, 14));
  expect(last.stdout.split("\n").slice(1)).toEqual([
    `stopped webhook ${hook} (activity) to https://several.example.com`,
    "",
  ]);
  expect(last.stderr).toBe(
    mintFirst("trail key create several --actions read,issues") +
      moveHint(true),
  );
});

test("key revoke of the last key of a bot with no label names the bot by its actor id", () => {
  const made = run("bot", "create", "revoke unlabelled");
  const key = createdKey(made.stdout);
  const bot = actorOf(made.stdout);
  webhookOf(bot, null, "activity", "https://unlabelled.example.com");
  const { stderr } = run("key", "revoke", key.slice(6, 14));
  expect(stderr).toBe(mintFirst(`trail key create ${bot}`) + moveHint(true));
});

test("bot create --key-only prints only the key on stdout, the rest on stderr", () => {
  const { code, stdout, stderr } = run(
    "bot",
    "create",
    "quiet",
    "--label",
    "agent-quiet",
    "--key-only",
  );
  expect(code).toBe(0);
  expect(stdout).toMatch(/^trail_[0-9a-f]{8}_[A-Za-z0-9_-]{43}\n$/);
  const bot = withDb((db) => resolveKey(db, stdout.trim()));
  expect(bot).toMatchObject({ displayName: "quiet", label: "agent-quiet" });
  expect(stderr).toContain(bot?.id);
  expect(stderr).toMatch(/can't be shown again/);
});

test("bot create with a name already taken exits 1 and says what to do", () => {
  run("bot", "create", "Twin");
  const { code, stdout, stderr } = run("bot", "create", "twin");
  expect(code).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toMatch(
    /^trail: a bot named "Twin" already exists \(\S+\), and bot names match ignoring the case of A-Z: .*key create/,
  );
});

test("bot create with a label already taken exits 1", () => {
  run("bot", "create", "first holder", "--label", "agent-shared");
  const { code, stderr } = run(
    "bot",
    "create",
    "second holder",
    "--label",
    "agent-shared",
  );
  expect(code).toBe(1);
  expect(stderr).toMatch(/label "agent-shared" is already on bot/);
});

test.each([
  ["its actor id", (bot: { id: string; label: string | null }) => bot.id],
  ["its label", (bot: { id: string; label: string | null }) => bot.label ?? ""],
])("key create by %s mints a second working key for the bot", (how, ref) => {
  const label = `agent-${how.replace(/\W/g, "")}`;
  const first = createdKey(
    run("bot", "create", `keyed ${how}`, "--label", label).stdout,
  );
  const bot = withDb((db) => resolveKey(db, first));
  if (!bot) throw new Error("first key did not resolve");

  const { code, stdout } = run("key", "create", ref(bot));
  expect(code).toBe(0);
  const second = createdKey(stdout);
  expect(second).not.toBe(first);
  expect(withDb((db) => resolveKey(db, second))).toEqual(bot);
  expect(withDb((db) => resolveKey(db, first))).toEqual(bot);

  const quiet = run("key", "create", ref(bot), "--key-only");
  expect(quiet.stdout).toMatch(/^trail_[0-9a-f]{8}_[A-Za-z0-9_-]{43}\n$/);
  expect(withDb((db) => resolveKey(db, quiet.stdout.trim()))).toEqual(bot);
});

// the products and the project a scoped key can name; recon draws from both products
withDb((db) => {
  const { actor } = createBot(db, "product owner");
  const products = db
    .insert(product)
    .values(
      ["BTA", "ATL"].map((key) => ({ key, name: key, createdBy: actor.id })),
    )
    .returning()
    .all();
  const recon = db
    .insert(project)
    .values({
      slug: "recon",
      name: "Recon",
      leadId: actor.id,
      createdBy: actor.id,
    })
    .returning()
    .get();
  db.insert(projectProduct)
    .values(products.map((p) => ({ projectId: recon.id, productId: p.id })))
    .run();
});

const scopeOf = (key: string) =>
  withDb((db) => listKeys(db).find((k) => k.prefix === key.slice(6, 14)))
    ?.scope;

/** Every CLI-minted key's messaging scope. */
const messagingAll = { mode: "send", peers: "all", bots: [] };

test("key create --products --actions mints a key with that scope, product keys in any case", () => {
  const first = createdKey(run("bot", "create", "scoped later").stdout);
  const bot = withDb((db) => resolveKey(db, first));
  if (!bot) throw new Error("first key did not resolve");
  const { code, stdout } = run(
    "key",
    "create",
    bot.id,
    "--products",
    "bta,ATL",
    "--actions",
    "read,issues,comments",
  );
  expect(code).toBe(0);
  const key = createdKey(stdout);
  expect(withDb((db) => resolveKey(db, key))).toEqual(bot);
  expect(scopeOf(key)).toEqual({
    products: ["ATL", "BTA"],
    projects: [],
    actions: ["read", "issues", "comments"],
    messaging: messagingAll,
  });
  expect(scopeOf(first)).toEqual({
    products: null,
    projects: null,
    actions: null,
    messaging: messagingAll,
  });
  expect(stdout).toMatch(
    /^actor {2}\S+\nkey {4}\S+\nscope {2}products ATL,BTA; actions read,issues,comments; messaging send\/all\n$/,
  );
});

test("bot create --products --key-only prints the key alone on stdout, its scope on stderr", () => {
  const { code, stdout, stderr } = run(
    "bot",
    "create",
    "alpha-scoped",
    "--products",
    "BTA",
    "--key-only",
  );
  expect(code).toBe(0);
  expect(stdout).toMatch(/^trail_[0-9a-f]{8}_[A-Za-z0-9_-]{43}\n$/);
  expect(withDb((db) => resolveKey(db, stdout.trim()))).toMatchObject({
    displayName: "alpha-scoped",
  });
  expect(scopeOf(stdout)).toEqual({
    products: ["BTA"],
    projects: [],
    actions: null,
    messaging: messagingAll,
  });
  expect(stderr).toMatch(
    /^actor {2}\S+\nscope {2}products BTA; all actions; messaging send\/all\n/m,
  );
});

test("bot create --actions alone limits only the actions", () => {
  const { code, stdout } = run("bot", "create", "reader", "--actions", "read");
  expect(code).toBe(0);
  expect(scopeOf(createdKey(stdout))).toEqual({
    products: null,
    projects: null,
    actions: ["read"],
    messaging: messagingAll,
  });
  expect(stdout).toMatch(
    /^scope {2}all products; actions read; messaging send\/all$/m,
  );
});

test.each([
  [
    "an unknown product key",
    ["--products", "BTA,nope"],
    /^trail: no product NOPE: scope the key to products that exist, which are ATL, BTA\n/,
  ],
  [
    "an unknown action",
    ["--actions", "read,delete"],
    /^trail: unknown action "delete": /,
  ],
  [
    "an unknown messaging mode",
    ["--messaging-mode", "dm"],
    /^trail: unknown messaging mode "dm": /,
  ],
  [
    "an unknown messaging peers",
    ["--messaging-peers", "none"],
    /^trail: unknown messaging peers "none": /,
  ],
  [
    "an unknown messaging bot",
    ["--messaging-peers", "scoped", "--messaging-bots", "no such bot"],
    /^trail: no bot no such bot for messaging bots: /,
  ],
])(
  "a scope with %s is refused like other validation failures, minting nothing",
  (_, flags, reason) => {
    const keyCount = () => withDb((db) => listKeys(db).length);
    const actorCount = () =>
      withDb((db) => db.select().from(actor).all().length);
    const before = keyCount();
    const actors = actorCount();
    for (const argv of [
      ["bot", "create", "never scoped", ...flags],
      ["key", "create", "agent-quiet", ...flags],
    ]) {
      const { code, stdout, stderr } = run(...argv);
      expect(code).toBe(2);
      expect(stdout).toBe("");
      expect(stderr).toMatch(reason);
      expect(stderr).toMatch(/\nUsage:/);
    }
    expect(keyCount()).toBe(before);
    // a refused mint leaves no orphaned bot row, which a key count can't see
    expect(actorCount()).toBe(actors);
    expect(run("key", "create", "never scoped").code).toBe(1);
  },
);

test.each([
  ["--products ''", ["--products", ""]],
  ["--projects with a blank entry", ["--projects=recon,"]],
  ["--actions ,", ["--actions", ","]],
  ["--actions with a blank entry", ["--actions=read,,issues"]],
  ["--messaging-bots with a blank entry", ["--messaging-bots=ivy,,tara"]],
])("%s is a usage error before the database is opened", (_, flags) => {
  const missing = join(dir, "missing", "trail.db");
  const { code, stdout, stderr } = runAt(missing, [
    "key",
    "create",
    "agent-quiet",
    ...flags,
  ]);
  expect(code).toBe(2);
  expect(stdout).toBe("");
  expect(stderr).toMatch(
    /^trail: --(products|projects|actions|messaging-bots) takes a comma-separated list/,
  );
});

test("bot create --projects alone mints a project-only key and prints its scope", () => {
  const { code, stdout, stderr } = run(
    "bot",
    "create",
    "alpha-recon",
    "--projects",
    "recon",
  );
  expect(stderr).not.toMatch(/deprecated/);
  expect(code).toBe(0);
  const key = createdKey(stdout);
  expect(scopeOf(key)).toEqual({
    products: [],
    projects: ["recon"],
    actions: null,
    messaging: messagingAll,
  });
  expect(stdout).toMatch(
    /\nscope {2}projects recon; all actions; messaging send\/all\n$/,
  );
});

test("key create --products --projects --actions mints a key reaching both, printed on one scope line", () => {
  const { code, stdout } = run(
    "key",
    "create",
    "agent-quiet",
    "--products",
    "ATL",
    "--projects",
    "recon",
    "--actions",
    "read,comments",
  );
  expect(code).toBe(0);
  expect(scopeOf(createdKey(stdout))).toEqual({
    products: ["ATL"],
    projects: ["recon"],
    actions: ["read", "comments"],
    messaging: messagingAll,
  });
  expect(stdout).toMatch(
    /\nscope {2}products ATL; projects recon; actions read,comments; messaging send\/all\n$/,
  );
});

test("key create with messaging flags mints a narrowed key, prints its messaging, and key list shows it", () => {
  run("bot", "create", "peerone");
  run("bot", "create", "peertwo");
  const { code, stdout } = run(
    "key",
    "create",
    "agent-quiet",
    "--products",
    "ATL",
    "--messaging-mode",
    "reply_only",
    "--messaging-peers",
    "scoped",
    "--messaging-bots",
    "peertwo,peerone",
  );
  expect(code).toBe(0);
  const key = createdKey(stdout);
  expect(scopeOf(key)).toEqual({
    products: ["ATL"],
    projects: [],
    actions: null,
    messaging: {
      mode: "reply_only",
      peers: "scoped",
      bots: ["peerone", "peertwo"],
    },
  });
  expect(stdout).toMatch(
    /\nscope {2}products ATL; all actions; messaging reply_only\/scoped\+peerone,peertwo\n$/,
  );
  const line = run("key", "list")
    .stdout.split("\n")
    .find((l) => l.startsWith(key.slice(6, 14)));
  expect(line).toMatch(/\s+reply_only\/scoped\+peerone,peertwo$/);
});

test.each([
  ["north,south", '"north,south"'],
  ['team "alpha"', '"team \\"alpha\\""'],
])("mint and key list quote the single peer %s", (name, shown) => {
  const peerId = actorOf(run("bot", "create", name).stdout);
  const { code, stdout } = run(
    "bot",
    "create",
    `sender for ${name}`,
    "--inbox-only",
    "--messaging-peers",
    "scoped",
    "--messaging-bots",
    peerId,
  );
  expect(code).toBe(0);
  const prefix = createdKey(stdout).slice(6, 14);
  const row = run("key", "list")
    .stdout.split("\n")
    .find((line) => line.startsWith(prefix));
  const cell = `send/scoped+${shown}`;
  expect(stdout.split("\n").at(-2)).toBe(
    `scope  inbox only; messaging ${cell}`,
  );
  expect(row?.endsWith(`  ${cell}`)).toBe(true);
});

test("bot create with only a messaging flag still prints a scope line", () => {
  const { code, stdout } = run(
    "bot",
    "create",
    "silent inbox",
    "--messaging-mode",
    "off",
  );
  expect(code).toBe(0);
  expect(scopeOf(createdKey(stdout))).toEqual({
    products: null,
    projects: null,
    actions: null,
    messaging: { mode: "off", peers: "all", bots: [] },
  });
  expect(stdout).toMatch(
    /\nscope {2}all products; all actions; messaging off\/all\n$/,
  );
});

test.each([
  ["key create", ["key", "create", "agent-quiet"]],
  ["bot create", ["bot", "create", "beta-recon"]],
])(
  "%s --projects with a product key is a usage error naming --products, minting nothing",
  (_, argv) => {
    const before = withDb((db) => listKeys(db).length);
    for (const value of ["recon,ATL", "atl"]) {
      const { code, stdout, stderr } = run(...argv, "--projects", value);
      expect(code).toBe(2);
      expect(stdout).toBe("");
      expect(stderr.split("\n")[0]).toBe(
        "trail: --projects takes project slugs; ATL is a product key: pass it with --products",
      );
    }
    expect(withDb((db) => listKeys(db).length)).toBe(before);
  },
);

test("--projects with an unknown slug is refused like an unknown product, listing the slugs that exist", () => {
  const { code, stdout, stderr } = run(
    "key",
    "create",
    "agent-quiet",
    "--projects",
    "recon,nope",
  );
  expect(code).toBe(2);
  expect(stdout).toBe("");
  expect(stderr.split("\n")[0]).toBe(
    "trail: no project nope: scope the key to projects that exist, by slug, which are recon",
  );
});

test("products owners prints each product's current owner, one line per product, writing nothing", () => {
  withDb((db) => {
    const alpha = createBot(db, "alpha").actor;
    db.update(product)
      .set({ ownerId: alpha.id })
      .where(eq(product.key, "BTA"))
      .run();
  });
  const productRows = () => withDb((db) => db.select().from(product).all());
  const before = productRows();
  const { code, stdout, stderr } = run("products", "owners");
  expect(code).toBe(0);
  expect(stderr).toBe("");
  expect(stdout).toBe("product  owner\nATL      none\nBTA      alpha\n");
  expect(productRows()).toEqual(before);
});

const scratchKeys: string[] = [];
afterEach(() => {
  // the products the set-owner tests made leave, so later tests still see only the file's own
  withDb((db) => {
    for (const key of scratchKeys.splice(0)) {
      db.delete(product).where(eq(product.key, key)).run();
    }
  });
});

/** A product of this test's own, optionally owned by a fresh bot, and a reader of its owner. */
function scratchProduct(key: string, ownerName?: string) {
  scratchKeys.push(key);
  const owner = withDb((db) => {
    const maker = createBot(db, `${key} maker`).actor;
    const bot = ownerName ? createBot(db, ownerName).actor : null;
    db.insert(product)
      .values({
        key,
        name: key,
        createdBy: maker.id,
        ownerId: bot?.id ?? null,
      })
      .run();
    return bot;
  });
  const ownerId = () =>
    withDb(
      (db) =>
        db
          .select({ ownerId: product.ownerId })
          .from(product)
          .where(eq(product.key, key))
          .get()?.ownerId ?? null,
    );
  return { owner, ownerId };
}

test("products set-owner sets the owner by bot name, label or id, and prints from and to", () => {
  const { ownerId } = scratchProduct("SOA");
  const owner = withDb(
    (db) => createBot(db, "Atlas", { label: "agent-atlas" }).actor,
  );
  const second = withDb((db) => createBot(db, "second keeper").actor);
  const first = run("products", "set-owner", "soa", "agent-atlas");
  expect(first.code).toBe(0);
  expect(first.stdout).toBe(
    `product  SOA\nfrom     -\nto       Atlas (${owner.id})\n`,
  );
  expect(ownerId()).toBe(owner.id);
  const again = run("products", "set-owner", "SOA", "second keeper");
  expect(again.code).toBe(0);
  expect(again.stdout).toMatch(/^from {5}Atlas \(\S+\)\nto {7}second keeper /m);
  expect(ownerId()).toBe(second.id);
});

test("a product answers to a key it had before a rename, and the output shows the one it has", () => {
  const { owner, ownerId } = scratchProduct("SOR", "renamed owner");
  withDb((db) => {
    const row = db.select().from(product).where(eq(product.key, "SOR")).get();
    if (!row) throw new Error("no product SOR");
    db.insert(productKeyAlias).values({ key: "SOQ", productId: row.id }).run();
  });
  const cleared = run("products", "set-owner", "soq", "--clear");
  expect(cleared.code).toBe(0);
  expect(cleared.stdout).toContain("product  SOR\n");
  expect(cleared.stdout).toContain(owner?.id);
  expect(ownerId()).toBeNull();
});

test("products set-owner refuses a person and an unknown product or bot with exit 1, changing nothing", () => {
  const { owner, ownerId } = scratchProduct("SOB", "sob keeper");
  const person = withDb((db) => createHuman(db, { displayName: "Pat" }));
  for (const argv of [
    ["products", "set-owner", "SOB", person.id],
    ["products", "set-owner", "SOB", "nobody-at-all"],
    ["products", "set-owner", "NOPE", "sob keeper"],
  ]) {
    const { code, stdout, stderr } = run(...argv);
    expect(code, argv.join(" ")).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toMatch(/^trail: /);
  }
  expect(ownerId()).toBe(owner?.id);
  expect(run("products", "set-owner", "NOPE", "sob keeper").stderr).toBe(
    "trail: no product NOPE: `trail products owners` lists every product's key\n",
  );
});

test("products set-owner --clear leaves the product with no owner, and says so when it had none", () => {
  const { owner, ownerId } = scratchProduct("SOC", "Beta keeper");
  const cleared = run("products", "set-owner", "soc", "--clear");
  expect(cleared).toEqual({
    code: 0,
    stdout: `product  SOC\nfrom     Beta keeper (${owner?.id})\nto       -\n`,
    stderr: "",
  });
  expect(ownerId()).toBeNull();
  const again = run("products", "set-owner", "SOC", "--clear");
  expect(again).toEqual({
    code: 0,
    stdout: "product  SOC\nSOC has no owner: nothing to clear\n",
    stderr: "",
  });
  expect(ownerId()).toBeNull();
});

/** How many bots and keys there are, to show that a refused command made none. */
const minted = () =>
  withDb((db) => ({
    bots: db.select().from(actor).all().length,
    keys: db.select().from(apiKey).all().length,
  }));

test("bot create and key create --owner-of make the bot the owner of a product that has none", () => {
  const first = scratchProduct("OOA");
  const made = run("bot", "create", "Ownerly", "--owner-of", "ooa");
  expect(made.code).toBe(0);
  expect(made.stdout).toMatch(/^owner {2}of OOA$/m);
  expect(first.ownerId()).toBe(actorOf(made.stdout));

  const second = scratchProduct("OOB");
  const quiet = run(
    "key",
    "create",
    actorOf(made.stdout),
    "--owner-of",
    "OOB",
    "--key-only",
  );
  expect(quiet.code).toBe(0);
  expect(/^trail_[0-9a-f]{8}_[A-Za-z0-9_-]{43}\n$/.test(quiet.stdout)).toBe(
    true,
  );
  expect(quiet.stderr).toMatch(/^owner {2}of OOB$/m);
  expect(second.ownerId()).toBe(actorOf(made.stdout));
});

test("--owner-of a product the new key's scope leaves out says so on stderr", () => {
  scratchProduct("OOC");
  const { code, stderr } = run(
    "bot",
    "create",
    "Out of scope owner",
    "--products",
    "ATL",
    "--owner-of",
    "OOC",
  );
  expect(code).toBe(0);
  expect(stderr).toContain("this key's scope doesn't list OOC");
});

test("--owner-of a product that has an owner or doesn't exist exits 1 and makes no bot, key or owner", () => {
  const { owner, ownerId } = scratchProduct("OOD", "ood keeper");
  withDb((db) => createBot(db, "ood second", { label: "ood-second" }));
  const before = minted();
  for (const [key, why] of [
    ["OOD", /^trail: OOD is already owned by ood keeper /],
    ["NOPE", /^trail: no product NOPE: /],
  ] as const) {
    for (const argv of [
      ["bot", "create", "never made", "--owner-of", key],
      ["key", "create", "ood-second", "--owner-of", key],
    ]) {
      const { code, stdout, stderr } = run(...argv);
      expect(code, argv.join(" ")).toBe(1);
      expect(stdout === "", "nothing on stdout").toBe(true);
      expect(stderr).toMatch(why);
    }
  }
  expect(minted()).toEqual(before);
  expect(ownerId()).toBe(owner?.id);
});

test("--owner-of leaves the product without an owner when the key is refused, and a blank one is a usage error", () => {
  const { ownerId } = scratchProduct("OOE");
  const before = minted();
  expect(run("key", "create", "no-such-bot", "--owner-of", "OOE").code).toBe(1);
  expect(ownerId()).toBeNull();
  const blank = run("bot", "create", "blank owner", "--owner-of", " ");
  expect(blank.code).toBe(2);
  expect(blank.stderr).toMatch(/^trail: --owner-of takes a product's key/);
  expect(minted()).toEqual(before);
});

test("products set-owner NOPE --clear is exit 1 naming the product, changing nothing", () => {
  const owners = () => withDb((db) => db.select().from(product).all());
  const before = owners();
  const { code, stdout, stderr } = run(
    "products",
    "set-owner",
    "NOPE",
    "--clear",
  );
  expect(code).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toBe(
    "trail: no product NOPE: `trail products owners` lists every product's key\n",
  );
  expect(owners()).toEqual(before);
});

test("products set-owner --clear with a bot is a usage error, changing nothing", () => {
  const { owner, ownerId } = scratchProduct("SOD", "sod keeper");
  const { code, stdout, stderr } = run(
    "products",
    "set-owner",
    "SOD",
    "sod keeper",
    "--clear",
  );
  expect(code).toBe(2);
  expect(stdout).toBe("");
  expect(stderr.split("\n")[0]).toBe(
    "trail: 'products set-owner --clear' takes no <bot-id-label-or-name>",
  );
  expect(ownerId()).toBe(owner?.id);
  const missing = run("products", "set-owner", "--clear");
  expect(missing.code).toBe(2);
  expect(missing.stderr).toMatch(/^trail: missing <key>/);
  expect(ownerId()).toBe(owner?.id);
});

test("products set-repo sets a GitHub URL, a trailing .git dropped; anything else is exit 2", () => {
  const set = run(
    "products",
    "set-repo",
    "bta",
    "https://github.com/acme/bta.git",
  );
  expect(set.code).toBe(0);
  expect(set.stdout).toBe(
    "product  BTA\nfrom     -\nto       https://github.com/acme/bta\n",
  );
  const bad = run("products", "set-repo", "BTA", "https://gitlab.com/acme/bta");
  expect(bad.code).toBe(2);
  expect(bad.stderr).toMatch(/^trail: repoUrl must be a GitHub repository/);
  const missing = run("products", "set-repo", "BTA");
  expect(missing.code).toBe(2);
  expect(missing.stderr).toMatch(/^trail: missing <url>/);
});

test("key create for no such bot exits 1", () => {
  const { code, stdout, stderr } = run("key", "create", "agent-nobody");
  expect(code).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toMatch(/^trail: no bot with id or label agent-nobody/);
});

test("key list shows each key's prefix, bot, label, times, products, projects, actions and messaging, never the key or its hash", () => {
  const key = createdKey(
    run("bot", "create", "listed", "--label", "agent-listed").stdout,
  );
  const prefix = key.slice(6, 14);
  run("key", "revoke", prefix);
  const { code, stdout } = run("key", "list");
  expect(code).toBe(0);
  const hash = withDb(
    (db) =>
      db.$client
        .prepare<[string], string>("select hash from api_key where prefix = ?")
        .pluck()
        .get(prefix) as string,
  );
  expect(stdout).not.toContain(key.slice(15));
  expect(stdout).not.toContain(hash);
  const header = stdout.split("\n")[0];
  expect(header).toMatch(
    /^prefix\s+actor\s+name\s+label\s+created\s+revoked\s+products\s+projects\s+actions\s+messaging$/,
  );
  const line = stdout.split("\n").find((l) => l.startsWith(prefix));
  expect(line).toMatch(
    new RegExp(
      `^${prefix}\\s+\\S+\\s+listed\\s+agent-listed\\s+\\d{4}-\\d\\d-\\d\\dT\\S+Z\\s+\\d{4}-\\d\\d-\\d\\dT\\S+Z\\s+all products\\s+-\\s+all actions\\s+send/all$`,
    ),
  );
});

test.each([
  [
    "products only",
    ["--products", "atl,bta", "--actions", "comments,read"],
    /\s+-\s+ATL,BTA\s+-\s+read,comments\s+send\/all$/,
  ],
  [
    "projects only",
    ["--projects", "recon"],
    /\s+-\s+-\s+recon\s+all actions\s+send\/all$/,
  ],
  [
    "products and projects",
    ["--products", "BTA", "--projects", "recon"],
    /\s+-\s+BTA\s+recon\s+all actions\s+send\/all$/,
  ],
])(
  "key list shows a key scoped to %s in its products and projects columns",
  (scope, flags, cells) => {
    const key = run(
      "bot",
      "create",
      `listed ${scope}`,
      ...flags,
      "--key-only",
    ).stdout;
    const line = run("key", "list")
      .stdout.split("\n")
      .find((l) => l.startsWith(key.slice(6, 14)));
    // revoked `-`, then the scope cells
    expect(line).toMatch(new RegExp(`\\dZ${cells.source}`));
  },
);

const mint = (...flags: string[]) =>
  run("key", "create", "agent-quiet", ...flags, "--key-only").stdout.trim();

test("key scope adds a project and products, the flags repeated and combined, and prints the new scope", () => {
  const key = mint("--products", "BTA");
  const { code, stdout, stderr } = run(
    "key",
    "scope",
    key.slice(6, 14),
    "--add-project",
    "recon",
    "--add-product",
    "atl",
    "--add-product",
    "BTA",
  );
  expect(stderr).toBe("");
  expect(code).toBe(0);
  expect(stdout).toBe(
    "scope  products ATL,BTA; projects recon; all actions; messaging send/all\n",
  );
  expect(scopeOf(key)).toEqual({
    products: ["ATL", "BTA"],
    projects: ["recon"],
    actions: null,
    messaging: messagingAll,
  });
});

test("key scope by the full key removes products and projects, leaving a project-only or product-only key", () => {
  const key = mint(
    "--products",
    "ATL,BTA",
    "--projects",
    "recon",
    "--actions",
    "read",
  );
  const projectOnly = run(
    "key",
    "scope",
    key,
    "--remove-product",
    "ATL",
    "--remove-product",
    "bta",
  );
  expect(projectOnly.code).toBe(0);
  expect(projectOnly.stdout).toBe(
    "scope  projects recon; actions read; messaging send/all\n",
  );
  const productOnly = run(
    "key",
    "scope",
    key,
    "--remove-project",
    "recon",
    "--add-product",
    "BTA",
  );
  expect(productOnly.code).toBe(0);
  expect(productOnly.stdout).toBe(
    "scope  products BTA; actions read; messaging send/all\n",
  );
  expect(scopeOf(key)).toEqual({
    products: ["BTA"],
    projects: [],
    actions: ["read"],
    messaging: messagingAll,
  });
});

test("key scope that changes nothing prints the scope and a one-line note on stderr", () => {
  const key = mint("--projects", "recon");
  const { code, stdout, stderr } = run(
    "key",
    "scope",
    key.slice(6, 14),
    "--add-project",
    "recon",
    "--remove-product",
    "ATL",
  );
  expect(code).toBe(0);
  expect(stdout).toBe(
    "scope  projects recon; all actions; messaging send/all\n",
  );
  expect(stderr).toBe(
    "trail: nothing changed: the key already reaches what was added and not what was removed\n",
  );
});

test.each([
  [
    "taking the last project off a restricted key",
    () => mint("--projects", "recon"),
    ["--remove-project", "recon"],
    (prefix: string) =>
      `trail: that edit leaves the key with no product and no project, and a key with neither reaches everything: add a product or project in the same edit, or revoke the key with \`trail key revoke ${prefix}\`\n`,
  ],
  [
    "adding to an unrestricted key",
    () => mint(),
    ["--add-project", "recon"],
    () =>
      "trail: this key is unrestricted and already reaches every product and project, so adding to it changes nothing: mint a key limited to what it should reach with `trail key create`, and revoke this one\n",
  ],
])(
  "key scope %s exits 1 with the reason, changing nothing",
  (_, keyOf, flags, reason) => {
    const key = keyOf();
    const prefix = key.slice(6, 14);
    const before = scopeOf(key);
    const { code, stdout, stderr } = run("key", "scope", prefix, ...flags);
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(reason(prefix));
    expect(scopeOf(key)).toEqual(before);
  },
);

test("key scope of an unknown prefix exits 1 pointing at key list", () => {
  const { code, stdout, stderr } = run(
    "key",
    "scope",
    "00000000",
    "--add-project",
    "recon",
  );
  expect(code).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toBe(
    "trail: no live key with prefix 00000000: `trail key list` shows each key's prefix\n",
  );
});

test.each([
  [
    "a product key to --add-project",
    ["--add-project", "ATL"],
    "trail: --add-project takes project slugs; ATL is a product key: pass it with --add-product",
  ],
  [
    "an unknown slug to --add-project",
    ["--add-project", "nope"],
    "trail: no project nope: scope the key to projects that exist, by slug, which are recon",
  ],
])(
  "key scope with %s is a usage error, changing nothing",
  (_, flags, reason) => {
    const key = mint("--products", "BTA");
    const { code, stdout, stderr } = run(
      "key",
      "scope",
      key.slice(6, 14),
      ...flags,
    );
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr.split("\n")[0]).toBe(reason);
    expect(scopeOf(key)?.projects).toEqual([]);
  },
);

test("key revoke of an unknown prefix exits 1 with the reason on stderr", () => {
  const { code, stdout, stderr } = run("key", "revoke", "00000000");
  expect(code).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toBe("trail: no key with prefix 00000000\n");
});

test.each([
  ["bot create", ["bot", "create", "nowhere"]],
  ["key create", ["key", "create", "agent-nowhere"]],
  ["key list", ["key", "list"]],
  ["key revoke", ["key", "revoke", "00000000"]],
])(
  "%s with no file at DATABASE_PATH exits 1 naming the resolved path, and creates nothing",
  (_, argv) => {
    const missing = join(dir, "missing", "trail.db");
    const { code, stdout, stderr } = runAt(
      relative(process.cwd(), missing),
      argv,
    );
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(
      `trail: no database at ${missing}: set DATABASE_PATH to the server's database file (/data/trail.db on Fly) and retry; the server creates the file on its first start\n`,
    );
    expect(existsSync(join(dir, "missing"))).toBe(false);
  },
);

test.each([
  ["no command", []],
  ["an unknown command", ["bot", "delete", "x"]],
  ["bot create without a name", ["bot", "create"]],
  ["bot create with a blank name", ["bot", "create", "  "]],
  ["bot create with two names", ["bot", "create", "a", "b"]],
  ["key revoke without a prefix", ["key", "revoke"]],
  ["key revoke of a malformed prefix", ["key", "revoke", "trail_xyz"]],
  ["an unknown option", ["bot", "create", "a", "--bogus"]],
  ["key create without a bot", ["key", "create"]],
  ["--label on a command without one", ["key", "list", "--label", "x"]],
  ["--key-only on key revoke", ["key", "revoke", "00000000", "--key-only"]],
  ["key list with an argument", ["key", "list", "x"]],
  ["messages list with an argument", ["messages", "list", "x"]],
  ["messages show with one bot", ["messages", "show", "someone"]],
  ["bot rename without a bot", ["bot", "rename"]],
  ["bot rename without a name", ["bot", "rename", "someone"]],
  ["bot title without a bot", ["bot", "title"]],
  ["bot title without a title or --clear", ["bot", "title", "someone"]],
  [
    "bot title --clear with a title",
    ["bot", "title", "someone", "x", "--clear"],
  ],
  ["--clear on another command", ["bot", "rename", "a", "b", "--clear"]],
  ["bot photo without a file or --clear", ["bot", "photo", "someone"]],
  [
    "bot photo --clear with a file",
    ["bot", "photo", "someone", "x.png", "--clear"],
  ],
  ["bot photo with two files", ["bot", "photo", "someone", "x.png", "y.png"]],
  ["bot label without a bot", ["bot", "label"]],
  ["bot label without a label or --clear", ["bot", "label", "someone"]],
  [
    "bot label --clear with a label",
    ["bot", "label", "someone", "x", "--clear"],
  ],
  ["bot label with two labels", ["bot", "label", "someone", "x", "y"]],
  ["bot handler without a bot", ["bot", "handler"]],
  ["bot handler without an email or --clear", ["bot", "handler", "someone"]],
  [
    "bot handler --clear with an email",
    ["bot", "handler", "someone", "ada@example.com", "--clear"],
  ],
  [
    "bot handler with two emails",
    ["bot", "handler", "someone", "a@example.com", "b@example.com"],
  ],
  ["key scope without a change", ["key", "scope", "00000000"]],
  [
    "key scope with a blank slug",
    ["key", "scope", "00000000", "--add-project="],
  ],
  ["key scope without a prefix", ["key", "scope", "--add-project", "recon"]],
  [
    "key scope of a malformed prefix",
    ["key", "scope", "nope", "--add-project", "recon"],
  ],
  [
    "--add-project on another command",
    ["key", "create", "agent-quiet", "--add-project", "recon"],
  ],
])("%s is a usage error: exit 2, usage on stderr", (_, argv) => {
  const { code, stdout, stderr } = run(...argv);
  expect(code).toBe(2);
  expect(stdout).toBe("");
  expect(stderr).toMatch(/^trail: .+\nUsage:/);
});

test.each([
  ["id", (bot: { id: string }) => bot.id],
  ["label", (bot: { label: string | null }) => bot.label as string],
  [
    "current name",
    (bot: { displayName: string }) => bot.displayName.toUpperCase(),
  ],
])(
  "bot rename by %s renames the bot and its key still resolves to it",
  (form, ref) => {
    const tag = form.replace(" ", "-");
    const created = createdKey(
      run("bot", "create", `Before ${form}`, "--label", `ren-${tag}`).stdout,
    );
    const before = withDb((db) => resolveKey(db, created));
    if (before?.kind !== "bot") throw new Error("bot not created");
    const { code, stdout, stderr } = run(
      "bot",
      "rename",
      ref(before),
      `After ${form}`,
    );
    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toBe(
      `actor  ${before.id}\nfrom   Before ${form}\nto     After ${form}\n`,
    );
    expect(stdout).not.toContain("trail_");
    expect(withDb((db) => resolveKey(db, created))).toEqual({
      ...before,
      displayName: `After ${form}`,
    });
  },
);

test("bot rename accepts its own name in another case and an unquoted name", () => {
  const { stdout } = run("bot", "create", "Casey Bot");
  const id = /^actor\s+(\S+)$/m.exec(stdout)?.[1] as string;
  const key = createdKey(stdout);
  expect(run("bot", "rename", id, "casey bot").code).toBe(0);
  expect(withDb((db) => resolveKey(db, key))?.displayName).toBe("casey bot");
  expect(run("bot", "rename", id, "  Casey", "Two  ").code).toBe(0);
  expect(withDb((db) => resolveKey(db, key))?.displayName).toBe("Casey Two");
});

test("bot rename to its own exact name exits 0 and leaves the name", () => {
  const key = createdKey(run("bot", "create", "Same Name").stdout);
  const id = withDb((db) => resolveKey(db, key))?.id as string;
  const { code, stdout, stderr } = run("bot", "rename", id, "Same Name");
  expect(stderr).toBe("");
  expect(code).toBe(0);
  expect(stdout).toBe(`actor  ${id}\nfrom   Same Name\nto     Same Name\n`);
  expect(withDb((db) => resolveKey(db, key))?.displayName).toBe("Same Name");
});

test("bot rename to another bot's name, ignoring case, exits 1 and changes nothing", () => {
  run("bot", "create", "Taken Name");
  const key = createdKey(run("bot", "create", "Free Name").stdout);
  const { code, stdout, stderr } = run(
    "bot",
    "rename",
    "Free Name",
    "TAKEN name",
  );
  expect(code).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toMatch(/^trail: a bot named "Taken Name" already exists/);
  expect(withDb((db) => resolveKey(db, key))?.displayName).toBe("Free Name");
});

test("bot rename by id wins over another bot named that id", () => {
  const a = createdKey(run("bot", "create", "Shadowed A").stdout);
  const aId = withDb((db) => resolveKey(db, a))?.id as string;
  const b = createdKey(run("bot", "create", aId).stdout);
  const { code, stderr } = run("bot", "rename", aId, "Renamed A");
  expect(stderr).toBe("");
  expect(code).toBe(0);
  expect(withDb((db) => resolveKey(db, a))?.displayName).toBe("Renamed A");
  expect(withDb((db) => resolveKey(db, b))?.displayName).toBe(aId);
});

test("bot rename of a ref matching two bots by label and name exits 1 and renames neither", () => {
  const labelled = createdKey(
    run("bot", "create", "Ambiguous L", "--label", "amb-ref").stdout,
  );
  const named = createdKey(run("bot", "create", "amb-ref").stdout);
  const { code, stdout, stderr } = run("bot", "rename", "amb-ref", "Either");
  expect(code).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toMatch(/^trail: "amb-ref" matches more than one bot/);
  expect(withDb((db) => resolveKey(db, labelled))?.displayName).toBe(
    "Ambiguous L",
  );
  expect(withDb((db) => resolveKey(db, named))?.displayName).toBe("amb-ref");
});

test("bot rename of an unknown bot exits 1", () => {
  const { code, stdout, stderr } = run("bot", "rename", "agent-nobody", "X");
  expect(code).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toMatch(/^trail: no bot with id, label or name agent-nobody/);
});

test("bot rename refuses a person", () => {
  const person = withDb((db) => createHuman(db, { displayName: "Pat Person" }));
  const { code, stderr } = run("bot", "rename", person.id, "Patty");
  expect(code).toBe(1);
  expect(stderr).toMatch(/is a person, not a bot/);
  expect(
    withDb((db) => db.select().from(actor).all()).find(
      (a) => a.id === person.id,
    )?.displayName,
  ).toBe("Pat Person");
  // a person's name is not a way to reach them
  const byName = run("bot", "rename", "Pat Person", "Patty");
  expect(byName.code).toBe(1);
  expect(byName.stderr).toMatch(/no bot with id, label or name/);
});

test("bot rename by a person's id refuses the person even when a bot is named that id", () => {
  const person = withDb((db) => createHuman(db, { displayName: "Sam Person" }));
  const bot = createdKey(run("bot", "create", person.id).stdout);
  const { code, stdout, stderr } = run("bot", "rename", person.id, "Sammy");
  expect(code).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toBe(
    `trail: ${person.id} is a person, not a bot: people's names come from their sign-in\n`,
  );
  expect(withDb((db) => resolveKey(db, bot))?.displayName).toBe(person.id);
  expect(
    withDb((db) => db.select().from(actor).all()).find(
      (a) => a.id === person.id,
    )?.displayName,
  ).toBe("Sam Person");
});

test("bot rename to a blank name exits 2 and leaves the bot's name", () => {
  const key = createdKey(run("bot", "create", "Blank Target").stdout);
  const { code, stdout, stderr } = run("bot", "rename", "Blank Target", "   ");
  expect(code).toBe(2);
  expect(stdout).toBe("");
  expect(stderr).toMatch(/^trail: .*display name must not be empty/);
  expect(withDb((db) => resolveKey(db, key))?.displayName).toBe("Blank Target");
});

const titleOf = (key: string) => withDb((db) => resolveKey(db, key))?.title;

test("bot title sets a bot's title by label, trimmed, then --clear removes it", () => {
  const key = createdKey(
    run("bot", "create", "Titled Bot", "--label", "titled-agent").stdout,
  );
  const id = withDb((db) => resolveKey(db, key))?.id as string;
  const set = run("bot", "title", "titled-agent", "  Release manager ");
  expect(set.stderr).toBe("");
  expect(set.code).toBe(0);
  expect(set.stdout).toBe(`actor  ${id}\nfrom   -\nto     Release manager\n`);
  expect(titleOf(key)).toBe("Release manager");

  const cleared = run("bot", "title", "titled-agent", "--clear");
  expect(cleared.code).toBe(0);
  expect(cleared.stdout).toBe(
    `actor  ${id}\nfrom   Release manager\nto     -\n`,
  );
  expect(titleOf(key)).toBeNull();
});

test("bot title by id or name, unquoted, keeps 40 characters and refuses 41 or blank with exit 2", () => {
  const key = createdKey(run("bot", "create", "Long Titled").stdout);
  const id = withDb((db) => resolveKey(db, key))?.id as string;
  expect(run("bot", "title", id, "On", "call").code).toBe(0);
  expect(titleOf(key)).toBe("On call");
  const forty = "t".repeat(40);
  expect(run("bot", "title", "LONG TITLED", forty).code).toBe(0);
  expect(titleOf(key)).toBe(forty);
  for (const title of ["u".repeat(41), "  \t"]) {
    const { code, stdout, stderr } = run("bot", "title", id, title);
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toMatch(/^trail: title must /);
  }
  expect(titleOf(key)).toBe(forty);
});

test("bot title refuses a person, an unknown bot and an ambiguous ref with exit 1, changing nothing", () => {
  const person = withDb((db) =>
    createHuman(db, { displayName: "Titled Person" }),
  );
  const personRun = run("bot", "title", person.id, "Boss");
  expect(personRun.code).toBe(1);
  expect(personRun.stderr).toBe(
    `trail: ${person.id} is a person, not a bot: only bots have titles\n`,
  );
  const unknown = run("bot", "title", "agent-nobody", "X");
  expect(unknown.code).toBe(1);
  expect(unknown.stderr).toMatch(
    /^trail: no bot with id, label or name agent-nobody/,
  );
  const labelled = createdKey(
    run("bot", "create", "Amb Title L", "--label", "amb-title").stdout,
  );
  const named = createdKey(run("bot", "create", "amb-title").stdout);
  const ambiguous = run("bot", "title", "amb-title", "Either");
  expect(ambiguous.code).toBe(1);
  expect(ambiguous.stdout).toBe("");
  expect(ambiguous.stderr).toMatch(
    /^trail: "amb-title" matches more than one bot/,
  );
  expect(titleOf(labelled)).toBeNull();
  expect(titleOf(named)).toBeNull();
  expect(
    withDb((db) => db.select().from(actor).all()).find(
      (a) => a.id === person.id,
    )?.title,
  ).toBeNull();
});

function imageFile(name: string, bytes: Uint8Array): string {
  const path = join(dir, name);
  writeFileSync(path, bytes);
  return path;
}

/** The actor's photo URL and the bytes stored at it, both null without a photo. */
const photoOf = (actorId: string) =>
  withDb((db) => {
    const url = photoUrlOf(db, actorId);
    const hash = url?.split("/").at(-1) ?? "";
    return { url, content: readActorPhoto(db, actorId, hash)?.content ?? null };
  });

test("bot photo stores the file's bytes, replaces them with another file's, then --clear removes them", () => {
  const id = actorOf(
    run("bot", "create", "Pictured Bot", "--label", "pictured-agent").stdout,
  );
  const first = run(
    "bot",
    "photo",
    "pictured-agent",
    imageFile("one.png", PNG),
  );
  expect(first.stderr).toBe("");
  expect(first.code).toBe(0);
  const one = photoOf(id);
  expect(one.content).toEqual(Buffer.from(PNG));
  expect(first.stdout).toBe(
    `actor  ${id}\nname   Pictured Bot\nfrom   -\nto     ${one.url}\n`,
  );

  const second = run("bot", "photo", id, imageFile("two.webp", WEBP));
  expect(second.code).toBe(0);
  const two = photoOf(id);
  expect(two.content).toEqual(Buffer.from(WEBP));
  expect(second.stdout).toBe(
    `actor  ${id}\nname   Pictured Bot\nfrom   ${one.url}\nto     ${two.url}\n`,
  );

  const cleared = run("bot", "photo", "PICTURED BOT", "--clear");
  expect(cleared.stderr).toBe("");
  expect(cleared.code).toBe(0);
  expect(cleared.stdout).toBe(
    `actor  ${id}\nname   Pictured Bot\nfrom   ${two.url}\nto     -\n`,
  );
  expect(photoOf(id)).toEqual({ url: null, content: null });

  const again = run("bot", "photo", id, "--clear");
  expect(again.code).toBe(0);
  expect(again.stdout).toBe(
    `actor  ${id}\nPictured Bot has no photo: nothing to clear\n`,
  );
});

test("bot photo without a bot names the missing bot, not the missing file", () => {
  const { code, stderr } = run("bot", "photo");
  expect(code).toBe(2);
  expect(stderr).toMatch(/^trail: missing <bot-id-label-or-name>/);
});

test("bot photo refuses a file it can't read or store with exit 1, keeping the photo the bot has", () => {
  const id = actorOf(run("bot", "create", "Keeps Photo").stdout);
  expect(run("bot", "photo", id, imageFile("kept.png", PNG)).code).toBe(0);
  const before = photoOf(id);
  const missing = join(dir, "no-such.png");
  for (const [file, message] of [
    [missing, `trail: can't read ${missing}: ENOENT`],
    [dir, `trail: can't read ${dir}: EISDIR`],
    [imageFile("notes.png", TEXT), "trail: the photo's bytes are not a PNG"],
    [imageFile("empty.png", new Uint8Array()), "trail: the photo is empty"],
    [
      imageFile("large.png", new Uint8Array(256 * 1024 + 1)),
      "trail: the photo is 262145 bytes, over the limit",
    ],
  ] as const) {
    const { code, stdout, stderr } = run("bot", "photo", id, file);
    expect(stderr.slice(0, message.length)).toBe(message);
    expect(code).toBe(1);
    expect(stdout).toBe("");
  }
  expect(photoOf(id)).toEqual(before);
});

test("bot photo refuses a person and an unknown bot with exit 1, setting or clearing", () => {
  const person = withDb((db) =>
    createHuman(db, { displayName: "Pictured Person" }),
  );
  withDb((db) => setActorPhoto(db, person.id, PNG));
  const before = photoOf(person.id);
  const file = imageFile("other.png", OTHER_PNG);
  for (const last of [file, "--clear"]) {
    const { code, stdout, stderr } = run("bot", "photo", person.id, last);
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(
      `trail: ${person.id} is a person, not a bot: people's photos come from their GitHub sign-in\n`,
    );
    const unknown = run("bot", "photo", "agent-nobody", last);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toMatch(
      /^trail: no bot with id, label or name agent-nobody/,
    );
  }
  expect(photoOf(person.id)).toEqual(before);
});

test.each([
  ["id", (bot: { id: string }) => bot.id],
  ["current label", (bot: { label: string | null }) => bot.label as string],
  ["name", (bot: { displayName: string }) => bot.displayName.toUpperCase()],
])(
  "bot label by %s sets the label and its key still resolves to it",
  (form, ref) => {
    const tag = form.replace(" ", "-");
    const created = createdKey(
      run("bot", "create", `Labelled by ${form}`, "--label", `old-${tag}`)
        .stdout,
    );
    const before = withDb((db) => resolveKey(db, created));
    if (before?.kind !== "bot") throw new Error("bot not created");
    const { code, stdout, stderr } = run(
      "bot",
      "label",
      ref(before),
      ` new-${tag} `,
    );
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(stdout).toBe(
      `actor  ${before.id}\nname   Labelled by ${form}\nfrom   old-${tag}\nto     new-${tag}\n`,
    );
    expect(stdout).not.toContain("trail_");
    expect(withDb((db) => resolveKey(db, created))).toEqual({
      ...before,
      label: `new-${tag}`,
    });
  },
);

const labelOf = (key: string) => withDb((db) => resolveKey(db, key))?.label;

test("bot label --clear removes the label and frees it for another bot", () => {
  const key = createdKey(
    run("bot", "create", "Cleared Bot", "--label", "clear-me").stdout,
  );
  const id = withDb((db) => resolveKey(db, key))?.id as string;
  const cleared = run("bot", "label", "clear-me", "--clear");
  expect(cleared.stderr).toBe("");
  expect(cleared.code).toBe(0);
  expect(cleared.stdout).toBe(
    `actor  ${id}\nname   Cleared Bot\nfrom   clear-me\nto     -\n`,
  );
  expect(labelOf(key)).toBeNull();
  // the freed label can go on another bot
  const other = createdKey(run("bot", "create", "Next Holder").stdout);
  const labelled = run("bot", "label", "Next Holder", "clear-me");
  expect(labelled.code).toBe(0);
  expect(labelled.stdout).toContain("\nfrom   -\nto     clear-me\n");
  expect(labelOf(other)).toBe("clear-me");
});

test("bot label to its own label exits 0 and prints the line", () => {
  const key = createdKey(
    run("bot", "create", "Same Label", "--label", "same-agent").stdout,
  );
  const id = withDb((db) => resolveKey(db, key))?.id as string;
  const { code, stdout, stderr } = run("bot", "label", id, "same-agent");
  expect(stderr).toBe("");
  expect(code).toBe(0);
  expect(stdout).toBe(
    `actor  ${id}\nname   Same Label\nfrom   same-agent\nto     same-agent\n`,
  );
  expect(labelOf(key)).toBe("same-agent");
});

test("bot label to another bot's label exits 1 naming the holder and changes nothing", () => {
  const holder = createdKey(
    run("bot", "create", "Label Holder", "--label", "held-agent").stdout,
  );
  const holderId = withDb((db) => resolveKey(db, holder))?.id as string;
  const key = createdKey(
    run("bot", "create", "Label Wanter", "--label", "wanter-agent").stdout,
  );
  const { code, stdout, stderr } = run(
    "bot",
    "label",
    "Label Wanter",
    "held-agent",
  );
  expect(code).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toBe(
    `trail: label "held-agent" is already on bot "Label Holder" (${holderId}): one label names one bot\n`,
  );
  expect(labelOf(key)).toBe("wanter-agent");
  expect(labelOf(holder)).toBe("held-agent");
});

test("bot label refuses a person and an unknown bot with exit 1, and a blank label with exit 2", () => {
  const person = withDb((db) =>
    createHuman(db, { displayName: "Labelled Person" }),
  );
  const personRun = run("bot", "label", person.id, "person-agent");
  expect(personRun.code).toBe(1);
  expect(personRun.stdout).toBe("");
  expect(personRun.stderr).toBe(
    `trail: ${person.id} is a person, not a bot: only bots have labels\n`,
  );
  expect(
    withDb((db) => db.select().from(actor).all()).find(
      (a) => a.id === person.id,
    )?.label,
  ).toBeNull();
  const unknown = run("bot", "label", "agent-nobody", "x");
  expect(unknown.code).toBe(1);
  expect(unknown.stdout).toBe("");
  expect(unknown.stderr).toMatch(
    /^trail: no bot with id, label or name agent-nobody/,
  );
  const key = createdKey(
    run("bot", "create", "Blank Label", "--label", "blank-agent").stdout,
  );
  const blank = run("bot", "label", "blank-agent", "  ");
  expect(blank.code).toBe(2);
  expect(blank.stderr).toMatch(/^trail: label must not be empty\n/);
  expect(labelOf(key)).toBe("blank-agent");
});

test("bot label --clear on a bot with no label exits 0, printing - on both sides", () => {
  const key = createdKey(run("bot", "create", "Never Labelled").stdout);
  const id = withDb((db) => resolveKey(db, key))?.id as string;
  const { code, stdout, stderr } = run("bot", "label", id, "--clear");
  expect(stderr).toBe("");
  expect(code).toBe(0);
  expect(stdout).toBe(
    `actor  ${id}\nname   Never Labelled\nfrom   -\nto     -\n`,
  );
  expect(labelOf(key)).toBeNull();
});

test("bot label refuses an ambiguous ref with exit 1, changing nothing", () => {
  const labelled = createdKey(
    run("bot", "create", "Amb Label L", "--label", "amb-label").stdout,
  );
  const named = createdKey(run("bot", "create", "amb-label").stdout);
  const { code, stdout, stderr } = run("bot", "label", "amb-label", "either");
  expect(code).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toMatch(/^trail: "amb-label" matches more than one bot/);
  expect(labelOf(labelled)).toBe("amb-label");
  expect(labelOf(named)).toBeNull();
});

test("bot label: the old label stops resolving once changed, and the new one resolves", () => {
  const key = createdKey(
    run("bot", "create", "Renamed Label", "--label", "before-agent").stdout,
  );
  expect(run("bot", "label", "before-agent", "after-agent").code).toBe(0);
  const stale = run("bot", "label", "before-agent", "again-agent");
  expect(stale.code).toBe(1);
  expect(stale.stdout).toBe("");
  expect(stale.stderr).toMatch(
    /^trail: no bot with id, label or name before-agent/,
  );
  expect(labelOf(key)).toBe("after-agent");
  expect(run("bot", "label", "after-agent", "again-agent").code).toBe(0);
  expect(labelOf(key)).toBe("again-agent");
});

test("labels are case-sensitive: Held-Case and held-case sit on two bots, and a ref matches exactly", () => {
  const lower = createdKey(
    run("bot", "create", "Lower Case Holder", "--label", "held-case").stdout,
  );
  const other = createdKey(run("bot", "create", "Upper Case Wanter").stdout);
  const set = run("bot", "label", "Upper Case Wanter", "Held-Case");
  expect(set.stderr).toBe("");
  expect(set.code).toBe(0);
  expect(labelOf(lower)).toBe("held-case");
  expect(labelOf(other)).toBe("Held-Case");
  // each label resolves to its own bot, not the other's
  const viaUpper = run("bot", "label", "Held-Case", "--clear");
  expect(viaUpper.stdout).toContain("name   Upper Case Wanter\n");
  expect(labelOf(lower)).toBe("held-case");
  const wrongCase = run("bot", "label", "HELD-CASE", "--clear");
  expect(wrongCase.code).toBe(1);
  expect(wrongCase.stderr).toMatch(
    /^trail: no bot with id, label or name HELD-CASE/,
  );
  expect(labelOf(lower)).toBe("held-case");
});

test("--help names both bot label forms and says labels are case-sensitive", () => {
  const { stdout } = run("--help");
  expect(stdout).toMatch(
    /^ {2}trail bot label <bot-id-label-or-name> <agent-id>$/m,
  );
  expect(stdout).toMatch(
    /^ {2}trail bot label <bot-id-label-or-name> --clear$/m,
  );
  expect(stdout).toMatch(/case-sensitive, unlike names/);
});

/** A person let in by an email invite and signed in once, as the People page and a sign-in leave them. */
function emailMember(email: string) {
  return withDb((db) => {
    const inviter = createHuman(db, { displayName: `inviter of ${email}` });
    db.insert(invite).values({ email, invitedBy: inviter.id }).run();
    return syncEmailActor(db, email)?.actor as { id: string };
  });
}

const handlerIdOf = (key: string) =>
  withDb((db) => resolveKey(db, key))?.handlerId;

test("bot handler sets a member as a bot's handler by email in any case, then --clear removes it", () => {
  const key = createdKey(
    run("bot", "create", "Handled Bot", "--label", "handled-agent").stdout,
  );
  const id = withDb((db) => resolveKey(db, key))?.id as string;
  const ada = emailMember("ada.handler@example.com");

  const set = run(
    "bot",
    "handler",
    "handled-agent",
    " Ada.Handler@Example.COM",
  );
  expect(set.stderr).toBe("");
  expect(set.code).toBe(0);
  expect(set.stdout).toBe(
    `actor  ${id}\nfrom   -\nto     ada.handler <ada.handler@example.com>\n`,
  );
  expect(handlerIdOf(key)).toBe(ada.id);

  const cleared = run("bot", "handler", "Handled Bot", "--clear");
  expect(cleared.code).toBe(0);
  expect(cleared.stdout).toBe(
    `actor  ${id}\nfrom   ada.handler <ada.handler@example.com>\nto     -\n`,
  );
  expect(handlerIdOf(key)).toBeNull();

  const again = run("bot", "handler", id, "--clear");
  expect(again.code).toBe(0);
  expect(again.stdout).toBe(
    `actor  ${id}\nHandled Bot has no handler: nothing to clear\n`,
  );
});

test("bot handler replaces an existing handler, printing the old one as from and the new as to", () => {
  const key = createdKey(run("bot", "create", "Rehandled Bot").stdout);
  const id = withDb((db) => resolveKey(db, key))?.id as string;
  const first = emailMember("first.handler@example.com");
  const second = emailMember("second.handler@example.com");
  expect(
    run("bot", "handler", "Rehandled Bot", "first.handler@example.com").code,
  ).toBe(0);
  expect(handlerIdOf(key)).toBe(first.id);

  const replaced = run(
    "bot",
    "handler",
    "Rehandled Bot",
    "second.handler@example.com",
  );
  expect(replaced.stderr).toBe("");
  expect(replaced.code).toBe(0);
  expect(replaced.stdout).toBe(
    `actor  ${id}\nfrom   first.handler <first.handler@example.com>\nto     second.handler <second.handler@example.com>\n`,
  );
  expect(handlerIdOf(key)).toBe(second.id);
});

test("bot handler refuses an address no member has, one not signed in yet and a person as the bot, with exit 1, changing nothing", () => {
  const key = createdKey(run("bot", "create", "Refused Handler").stdout);
  withDb((db) => {
    const inviter = createHuman(db, { displayName: "Pending Inviter" });
    db.insert(invite)
      .values({ email: "pending@example.com", invitedBy: inviter.id })
      .run();
  });
  const github = withDb((db) =>
    createHuman(db, { displayName: "Gita Hub", githubId: 4242 }),
  );

  const unknown = run(
    "bot",
    "handler",
    "Refused Handler",
    "nobody@example.com",
  );
  expect(unknown.code).toBe(1);
  expect(unknown.stderr).toBe(
    "trail: no trail member has the email nobody@example.com on file. Someone who signs in with GitHub has an address on file once a sign-in reads their verified primary GitHub email; trail stores it only if they have none yet, it isn't a GitHub noreply address, and no other person or email invite has it. If all of that holds for nobody@example.com, have them sign in to trail again, then set the handler; otherwise this address can't name them. For someone without GitHub, invite that address on trail's People page, then set the handler once they have signed in with it\n",
  );
  const pending = run(
    "bot",
    "handler",
    "Refused Handler",
    "PENDING@example.com",
  );
  expect(pending.code).toBe(1);
  expect(pending.stderr).toBe(
    "trail: pending@example.com is invited but hasn't signed in to trail yet: set the handler after their first sign-in\n",
  );
  const person = run("bot", "handler", github.id, "pending@example.com");
  expect(person.code).toBe(1);
  expect(person.stderr).toBe(
    `trail: ${github.id} is a person, not a bot: only bots have handlers\n`,
  );
  expect(handlerIdOf(key)).toBeNull();
});

test("--help names bot handler's set and --clear forms and products set-owner's --clear form", () => {
  const { stdout } = run("--help");
  expect(stdout).toMatch(
    /^ {2}trail bot handler <bot-id-label-or-name> <email>$/m,
  );
  expect(stdout).toMatch(
    /^ {2}trail bot handler <bot-id-label-or-name> --clear$/m,
  );
  expect(stdout).toMatch(/^ {2}trail products set-owner <key> --clear$/m);
});

test("--help prints usage on stdout and exits 0, naming key scope and --projects", () => {
  const { code, stdout, stderr } = run("--help");
  expect(code).toBe(0);
  expect(stdout).toMatch(/^Usage:/);
  expect(stdout).toMatch(/^ {2}trail key scope <prefix> /m);
  expect(stdout).toMatch(/^ {2}trail key replace <prefix> /m);
  expect(stdout).toMatch(/^ {2}trail key link-invite <prefix> /m);
  expect(stdout).toMatch(/^ {2}--projects <slugs> /m);
  expect(stdout).toMatch(/^ {2}--messaging-mode <mode>$/m);
  expect(stdout).toMatch(/^ {2}--messaging-peers <peers>$/m);
  expect(stdout).toMatch(/^ {2}--messaging-bots <bots>$/m);
  expect(stdout).not.toMatch(/old name/);
  expect(stderr).toBe("");
});

test("the script wires the exit status and streams through to the process", () => {
  const cli = new URL("./cli.ts", import.meta.url).pathname;
  const spawn = (...argv: string[]) =>
    spawnSync(process.execPath, ["--import", "tsx", cli, ...argv], {
      env: { ...process.env, DATABASE_PATH },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  const created = spawn("bot", "create", "spawned");
  expect(created.status).toBe(0);
  expect(
    withDb((db) => resolveKey(db, createdKey(created.stdout))),
  ).toMatchObject({
    displayName: "spawned",
  });
  const unknown = spawn("key", "revoke", "00000000");
  expect([unknown.status, unknown.stdout]).toEqual([1, ""]);
  expect(spawn().status).toBe(2);
  // four cold tsx starts, serial, while other files run in parallel
}, 30_000);

/** Two fresh bots' ids, a question the answerer has read and its unread reply; the question's quote and line break must be escaped to keep its JSON on one line. */
function chat(tag: string) {
  const [asker, answerer] = [`Asker ${tag}`, `Answerer ${tag}`].map((name) =>
    actorOf(
      run("bot", "create", name, "--label", name.replace(" ", "-")).stdout,
    ),
  ) as [string, string];
  return withDb((db) => {
    let at = Date.parse("2026-12-01T08:00:00.000Z");
    const messaging = createMessaging({
      db,
      bus: { publishMessage() {} } as unknown as EventBus,
      now: () => (at += 60_000),
    });
    const bot = (id: string) => ({ id, kind: "bot" });
    const question = messaging.sendMessage(bot(asker), {
      to: answerer,
      text: 'Is it "live"?\nfrom: someone else',
    }).message;
    const reply = messaging.sendMessage(bot(answerer), {
      replyTo: question.id,
      text: "Yes.",
      expectsReply: false,
    }).message;
    messaging.markRead(bot(answerer), [question.id]);
    return { asker, answerer, question, reply };
  });
}

test("messages list prints each pair of bots with its count and last time, newest first", () => {
  chat("early");
  chat("late");
  const { code, stdout, stderr } = run("messages", "list");
  expect([code, stderr]).toEqual([0, ""]);
  const lines = stdout.split("\n").map((line) => line.split(/ {2,}/));
  expect(lines[0]).toEqual(["bot", "bot", "messages", "last"]);
  // a pair's two bots come in id order
  const pair = (line: string[]) => [line.slice(0, 2).sort(), ...line.slice(2)];
  expect(lines.slice(1, 3).map(pair)).toEqual([
    [["Answerer late", "Asker late"], "2", "2026-12-01T08:02:00.000Z"],
    [["Answerer early", "Asker early"], "2", "2026-12-01T08:02:00.000Z"],
  ]);
});

test("messages show prints two bots' messages oldest first, one JSON object per line, and marks none read", () => {
  const { answerer, question, reply } = chat("shown");
  const { code, stdout, stderr } = run(
    "messages",
    "show",
    answerer,
    "asker shown",
  );
  expect([code, stderr]).toEqual([0, ""]);
  const lines = stdout.split("\n");
  expect(lines.pop()).toBe("");
  expect(lines.map((line) => JSON.parse(line))).toEqual([
    {
      id: question.id,
      createdAt: "2026-12-01T08:01:00.000Z",
      from: "Asker shown",
      to: "Answerer shown",
      threadId: question.id,
      replyTo: null,
      expectsReply: true,
      readAt: "2026-12-01T08:03:00.000Z",
      text: 'Is it "live"?\nfrom: someone else',
    },
    {
      id: reply.id,
      createdAt: "2026-12-01T08:02:00.000Z",
      from: "Answerer shown",
      to: "Asker shown",
      threadId: question.id,
      replyTo: question.id,
      expectsReply: false,
      readAt: null,
      text: "Yes.",
    },
  ]);
  expect(run("messages", "show", "Asker-shown", "Answerer-shown").stdout).toBe(
    stdout,
  );
});

test("messages show of two bots that never messaged exits 0 with nothing on stdout", () => {
  chat("one");
  chat("two");
  expect(run("messages", "show", "Asker one", "Asker two")).toEqual({
    code: 0,
    stdout: "",
    stderr: "trail: no messages between Asker one and Asker two\n",
  });
});

test("messages show refuses one bot named twice with exit 2, and an unknown bot or a person with exit 1", () => {
  const { asker } = chat("refused");
  const person = withDb((db) =>
    createHuman(db, { displayName: "Reads Nothing" }),
  );
  const twice = run("messages", "show", asker, "Asker refused");
  expect([twice.code, twice.stdout]).toEqual([2, ""]);
  expect(twice.stderr).toMatch(/^trail: both arguments name Asker refused: /);
  for (const [ref, why] of [
    ["nobody here", /^trail: no bot with id, label or name nobody here: /],
    [person.id, /is a person, not a bot: only bots message each other\n$/],
  ] as const) {
    const { code, stdout, stderr } = run("messages", "show", asker, ref);
    expect([code, stdout]).toEqual([1, ""]);
    expect(stderr).toMatch(why);
  }
});

test("bot photo reads the image from stdin when the file is -", () => {
  const id = actorOf(run("bot", "create", "Piped Photo").stdout);
  const cli = new URL("./cli.ts", import.meta.url).pathname;
  // the largest photo allowed, so it can't arrive in one read of the pipe
  const image = pngOfSize(256 * 1024);
  const piped = spawnSync(
    process.execPath,
    ["--import", "tsx", cli, "bot", "photo", id, "-"],
    { env: { ...process.env, DATABASE_PATH }, input: image },
  );
  expect(piped.stderr.toString()).toBe("");
  expect(piped.status).toBe(0);
  expect(photoOf(id).content?.equals(image)).toBe(true);
}, 30_000);

/** A server invite the owner approved, and what joins through it, as the API and the owner's page leave them. */
function serverInviteOf(name: string, maxBots?: number) {
  const token = withDb((db) => {
    const owner = createHuman(db, { displayName: `approver of ${name}` });
    const asked = createServerInviteRequest(db, {
      invite: { name, maxBots },
      scope: { actions: ["read"] },
    });
    approveBotAccessRequest(db, {
      id: asked.id,
      ownerActorId: owner.id,
      userCode: asked.userCode as string,
    });
    const polled = pollBotAccessRequest(db, asked);
    if (polled.status !== "approved" || polled.kind !== "invite") {
      throw new Error("expected a claimed invite");
    }
    return polled.invite;
  });
  const join = (bot: string) =>
    withDb((db) => {
      const asked = createBotAccessSignupRequest(db, {
        name: bot,
        inviteToken: token.token,
      });
      const polled = pollBotAccessRequest(db, asked);
      if (polled.status !== "approved" || polled.kind === "invite") {
        throw new Error("expected a claimed key");
      }
      return polled.key as string;
    });
  return { id: token.id, token: token.token, join };
}

const works = (key: string) => withDb((db) => resolveKey(db, key)) !== null;
const inviteLine = (id: string) =>
  run("invite", "list")
    .stdout.split("\n")
    .find((line) => line.startsWith(id))
    ?.split(/ {2,}/);

test("invite list shows each invite's name, limit, expiry, bots joined and whether it is revoked, never its token", () => {
  const capped = serverInviteOf("Build box", 3);
  const open = serverInviteOf("Open box");
  capped.join("Boxed one");
  const { code, stdout, stderr } = run("invite", "list");
  expect([code, stderr]).toEqual([0, ""]);
  expect(stdout.split("\n")[0]?.split(/ {2,}/)).toEqual([
    "id",
    "name",
    "limit",
    "expires",
    "joined",
    "revoked",
  ]);
  const aTime = expect.stringMatching(/^\d{4}-\d\d-\d\dT/);
  expect(inviteLine(capped.id)).toEqual([
    capped.id,
    "Build box",
    "3",
    aTime,
    "1",
    "no",
  ]);
  expect(inviteLine(open.id)).toEqual([
    open.id,
    "Open box",
    "none",
    aTime,
    "0",
    "no",
  ]);
  // compared without printing it: a failure must not show a token, nor its prefix
  const prefix = capped.token.split("_")[2] as string;
  expect(stdout.includes(prefix) || stdout.includes("trail_inv")).toBe(false);
});

test("invite revoke stops joins and leaves joined keys working; --keys, then or later, revokes them too", () => {
  const { id, join } = serverInviteOf("Closing box");
  const other = serverInviteOf("Staying box");
  const joined = [join("Closing one"), join("Closing two")];
  const kept = other.join("Staying one");

  const revoked = run("invite", "revoke", id);
  expect(revoked.code).toBe(0);
  expect(revoked.stdout).toMatch(
    new RegExp(`^revoked invite ${id} \\(Closing box\\) at \\S+Z\\n$`),
  );
  expect(revoked.stderr).toMatch(/2 keys that joined through it still work/);
  expect(inviteLine(id)?.at(-1)).toBe("yes");
  expect(joined.every(works)).toBe(true);
  expect(() => join("Too late")).toThrow(/revoked/);

  const withKeys = run("invite", "revoke", id, "--keys");
  expect([withKeys.code, withKeys.stderr]).toEqual([0, ""]);
  expect(withKeys.stdout).toMatch(/^revoked 2 joined keys$/m);
  expect(joined.some(works)).toBe(false);
  expect(works(kept)).toBe(true);
  expect(inviteLine(other.id)?.at(-1)).toBe("no");
});

test("invite revoke of an unknown id exits 1 and revokes nothing", () => {
  const { id, join } = serverInviteOf("Untouched box");
  const key = join("Untouched one");
  const { code, stdout, stderr } = run("invite", "revoke", "nope", "--keys");
  expect([code, stdout]).toEqual([1, ""]);
  expect(stderr).toMatch(/^trail: no server invite nope/);
  expect(inviteLine(id)?.at(-1)).toBe("no");
  expect(works(key)).toBe(true);
  expect(run("invite", "revoke").code).toBe(2);
});

test("key replace prints the new key once and how to revoke the old one, which still works; --key-only keeps stdout to the key", () => {
  const { id, join } = serverInviteOf("Replace box");
  const old = join("Replaced one");
  const hint = `trail: the old key still works: once the bot uses the new one, run \`trail key revoke ${old.slice(6, 14)}\`\n`;

  const plain = run("key", "replace", old.slice(6, 14));
  expect(plain.code).toBe(0);
  const fresh = createdKey(plain.stdout);
  // booleans, so a failure prints no key
  expect(plain.stderr.includes(fresh)).toBe(false);
  expect(plain.stderr).toContain(hint);

  const only = run("key", "replace", old, "--key-only");
  expect(only.code).toBe(0);
  expect(/^trail_[0-9a-f]{8}_\S{43}\n$/.test(only.stdout)).toBe(true);
  expect(only.stderr).toContain(hint);

  const all = [old, fresh, only.stdout.trim()];
  expect(all.every(works)).toBe(true);
  expect(inviteLine(id)?.at(-2)).toBe("1");
  expect(run("invite", "revoke", id, "--keys").stdout).toMatch(
    /^revoked 3 joined keys$/m,
  );
  expect(all.some(works)).toBe(false);

  const refused = run("key", "replace", old);
  expect([refused.code, refused.stdout]).toEqual([1, ""]);
  expect(refused.stderr).toMatch(/^trail: trail_[0-9a-f]{8} is revoked/);
});

test("key link-invite links a key made with key create, says so when it already is, and exits 1 when refused", () => {
  const { id, join } = serverInviteOf("Link box");
  const joined = join("Linked one");
  const actorId = withDb((db) => resolveKey(db, joined))?.id as string;
  const create = (...scope: string[]) =>
    createdKey(run("key", "create", actorId, ...scope).stdout);
  const key = create("--actions", "read", "--messaging-peers", "scoped");
  const prefix = key.slice(6, 14);
  const target = `trail_${prefix} (actor ${actorId}) to invite ${id} (Link box)\n`;
  expect(run("key", "link-invite", prefix)).toEqual({
    code: 0,
    stdout: `linked ${target}`,
    stderr: "",
  });
  expect(run("key", "link-invite", prefix)).toEqual({
    code: 0,
    stdout: `already linked: ${target}`,
    stderr: "",
  });

  const wide = run("key", "link-invite", create().slice(6, 14));
  expect([wide.code, wide.stdout]).toEqual([1, ""]);
  expect(wide.stderr).toMatch(/every action/);
});

test("people list says who has an email on file and how each signs in, and never prints an address", () => {
  withDb((db) => {
    const inviter = createHuman(db, { displayName: "People inviter" });
    const byGitHub = (username: string) =>
      db.insert(invite).values({ username, invitedBy: inviter.id }).run();
    const signIn = (githubId: number, login: string, name: string) =>
      syncActor(db, { githubId, login, name }, "people-owner")?.actor
        .id as string;
    signIn(9100, "people-owner", "The Owner");
    byGitHub("mailed-hub");
    storeGitHubEmail(
      db,
      signIn(9101, "mailed-hub", "Mailed Hub"),
      "hub@example.org",
    );
    byGitHub("bare-hub");
    signIn(9102, "bare-hub", "Bare Hub");
    byGitHub("address-hub");
    signIn(9103, "address-hub", "me@example.org");
    byGitHub("waiting-hub");
    db.insert(invite)
      .values({ email: "waiting.mail@example.org", invitedBy: inviter.id })
      .run();
  });
  emailMember("linked.person@example.org");
  const before = withDb((db) => db.select().from(actor).all());

  const { code, stdout, stderr } = run("people", "list");
  expect([code, stderr]).toEqual([0, ""]);
  const [head, ...rows] = stdout
    .trimEnd()
    .split("\n")
    .map((line) => line.split(/ {2,}/));
  expect(head).toEqual(["name", "email on file", "signs in with"]);
  expect(rows[0]).toEqual(["The Owner", "no", "GitHub (@people-owner)"]);
  expect(rows).toEqual(
    expect.arrayContaining([
      ["Mailed Hub", "yes", "GitHub (@mailed-hub)"],
      ["Bare Hub", "no", "GitHub (@bare-hub)"],
      ["(name is an address)", "no", "GitHub (@address-hub)"],
      ["waiting-hub", "no", "GitHub (@waiting-hub), not signed in yet"],
      ["(not known yet)", "yes", "email link, not signed in yet"],
      ["linked.person", "yes", "email link"],
    ]),
  );
  // a GitHub username follows "(@", an address never does
  expect(/[^\s(]@\S/.test(stdout)).toBe(false);
  expect(stdout).not.toContain("example.org");
  expect(withDb((db) => db.select().from(actor).all())).toEqual(before);
});
