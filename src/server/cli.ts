// `pnpm trail <command>`: operator commands against DATABASE_PATH.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { and, eq, inArray } from "drizzle-orm";
import { loadDatabaseConfig } from "./config.js";
import { type Db, migrate, openDatabase } from "./db/client.js";
import { actor, project } from "./db/schema.js";
import { linkKeyInvite } from "./service/bot-access.js";
import { ValidationError } from "./service/errors.js";
import {
  type Actor,
  andList,
  botByRef,
  createBot,
  createBotTx,
  createKey,
  createKeyTx,
  editKeyScope,
  type HandlerView,
  type KeyScopeEdit,
  type KeyScopeInput,
  type KeyScopeView,
  listKeys,
  renameBot,
  replaceKey,
  revokeKey,
  setBotHandler,
  setBotLabel,
  setBotPhoto,
  setBotTitle,
} from "./service/keys.js";
import { conversationMessages, listConversations } from "./service/messages.js";
import { listPeople, type PersonListing } from "./service/people.js";
import { PHOTO_MAX_BYTES, PHOTO_MAX_SIDE } from "./service/photos.js";
import {
  clearProductOwner,
  listProductOwners,
  mintOwnerOf,
  type ProductChange,
  setProductOwner,
  setProductRepo,
} from "./service/product-admin.js";
import { productIdsByKey } from "./service/product-keys.js";
import {
  listServerInvites,
  revokeServerInvite,
  revokeServerInviteKeys,
} from "./service/server-invites.js";
import { BOT_TITLE_MAX } from "./service/validate.js";

interface Output {
  write(chunk: string): unknown;
}

export interface CliIo {
  stdout: Output;
  stderr: Output;
  env?: NodeJS.ProcessEnv;
}

const usage = `Usage:
  trail bot create <name> [--label <agent-id>] [<scope>] [--owner-of <key>]
                   [--key-only]
                                   create a bot and print its key once
  trail bot rename <bot-id-label-or-name> <new name>
                                   change a bot's display name; its keys stay
  trail bot title <bot-id-label-or-name> <title>
  trail bot title <bot-id-label-or-name> --clear
                                   set a bot's title, 1 to ${BOT_TITLE_MAX} characters, shown
                                   beside its name; or remove it
  trail bot photo <bot-id-label-or-name> <file>
  trail bot photo <bot-id-label-or-name> --clear
                                   set a bot's photo from a PNG, JPEG or WebP
                                   file, or from stdin with -, at most ${PHOTO_MAX_BYTES / 1024} KB
                                   and ${PHOTO_MAX_SIDE} x ${PHOTO_MAX_SIDE} pixels; or remove it
  trail bot label <bot-id-label-or-name> <agent-id>
  trail bot label <bot-id-label-or-name> --clear
                                   set a bot's label, unique among bots and
                                   case-sensitive, unlike names; or remove
                                   it; its keys stay
  trail bot handler <bot-id-label-or-name> <email>
  trail bot handler <bot-id-label-or-name> --clear
                                   set the person a bot works for, the member
                                   with that address on file (any case), whom
                                   file_issue files for with filed_for
                                   "handler"; or remove it
  trail key create <bot-id-or-label> [<scope>] [--owner-of <key>] [--key-only]
                                   mint another key for an existing bot
  trail key replace <prefix> [--key-only]
                                   mint a key like this one, with its scope and
                                   server invite; this one works until revoked
  trail key link-invite <prefix>   link a key to the server invite its bot
                                   joined through, if its scope fits the invite
  trail key scope <prefix> [--add-product <key>] [--remove-product <key>]
                  [--add-project <slug>] [--remove-project <slug>]
                                   add products or projects to a limited key,
                                   or take them off, and print its new scope;
                                   each flag repeats, and one is required
  trail key list                   list every key's prefix, bot, times and scope
  trail key revoke <prefix>        revoke a key by its prefix or the full key
                                   and list the webhooks recording it, and
                                   those recording no key once the bot has no
                                   live key left, or, for an activity webhook,
                                   none with the read action
  trail invite list                list every server invite's id, name, limit of
                                   bots, expiry, bots joined and whether it is
                                   revoked, newest first; never its token
  trail invite revoke <id> [--keys]
                                   stop bots joining through a server invite;
                                   with --keys, also revoke every key that
                                   joined through it, replacements and
                                   linked keys included
  trail people list                list the people let in to trail, whether an
                                   email address is on file for each (never the
                                   address) and how they sign in
  trail messages list              list each pair of bots that has messaged,
                                   with the count and last time, newest first
  trail messages show <bot-id-label-or-name> <bot-id-label-or-name>
                                   print two bots' messages, oldest first, one
                                   JSON object per line; marks nothing read
  trail products owners            list each product's current owner bot, or none
  trail products set-owner <key> <bot-id-label-or-name>
  trail products set-owner <key> --clear
                                   make a bot the product's owner: it adds
                                   todos, accepts issues from triage and
                                   cancels any item; or leave it with none
  trail products set-repo <key> <url>
                                   set the product's GitHub repository,
                                   https://github.com/<owner>/<name>

  --label <agent-id>  the bot's id in the system that runs it, unique among bots
  --inbox-only        scope: messaging, the bot list and inbox webhooks only;
                      takes no --products, --projects or --actions
  --products <keys>   scope: limit the key to these products, like ATL,BTA
  --projects <slugs>  scope: limit the key to these projects, like recon, and
                      their items in whichever product they live in
  --actions <actions> scope: limit the key to these of read, issues, comments,
                      status_updates and admin, like read,issues,comments
  --messaging-mode <mode>
                      scope: off (no sends or replies), reply_only (replies
                      to messages received) or send (also starts messages);
                      default send
  --messaging-peers <peers>
                      scope: all (any bot) or scoped (owners of products
                      the key reaches directly or through projects,
                      plus --messaging-bots); default all
  --messaging-bots <bots>
                      scope: with scoped peers, also these bots to start
                      messages to, by name, label or id, like ivy,tara
  --owner-of <key>    bot create, key create: also make the bot the owner of
                      this product, which must have none; refused otherwise,
                      with no bot or key made
  --keys              invite revoke: also revoke the keys that joined through it,
                      replacements and linked keys included
  --key-only          print only the key on stdout; the rest goes to stderr
  --clear             bot title, bot photo, bot label, bot handler,
                      products set-owner: remove it instead of setting one
  --add-product <key>, --remove-product <key>, --add-project <slug>,
  --remove-project <slug>
                      key scope: the products and projects to add or take off;
                      a key left with neither is refused, as is adding to a
                      key that reaches everything

  <scope> is --inbox-only, --products, --projects, --actions,
  --messaging-mode, --messaging-peers and --messaging-bots, or any of them.
  A key with both --products and --projects reaches what either names; with
  neither (and no --inbox-only) it reaches every product; without --actions
  it has every action; without a messaging flag it sends to any bot. An
  --inbox-only key reaches no product and has no actions.
`;

const options = {
  help: { type: "boolean", short: "h" },
  label: { type: "string" },
  "inbox-only": { type: "boolean" },
  products: { type: "string" },
  projects: { type: "string" },
  actions: { type: "string" },
  "messaging-mode": { type: "string" },
  "messaging-peers": { type: "string" },
  "messaging-bots": { type: "string" },
  "owner-of": { type: "string" },
  keys: { type: "boolean" },
  "key-only": { type: "boolean" },
  clear: { type: "boolean" },
  "add-product": { type: "string", multiple: true },
  "remove-product": { type: "string", multiple: true },
  "add-project": { type: "string", multiple: true },
  "remove-project": { type: "string", multiple: true },
} as const;

type Flags = {
  label?: string;
  "inbox-only"?: boolean;
  products?: string;
  projects?: string;
  actions?: string;
  "messaging-mode"?: string;
  "messaging-peers"?: string;
  "messaging-bots"?: string;
  "owner-of"?: string;
  keys?: boolean;
  "key-only"?: boolean;
  clear?: boolean;
  "add-product"?: string[];
  "remove-product"?: string[];
  "add-project"?: string[];
  "remove-project"?: string[];
};

class UsageError extends Error {}

/** Runs one operator command and returns its exit status: 0 ok, 1 failed, 2 usage error. */
export function runCli(argv: readonly string[], io: CliIo): number {
  let positionals: string[];
  let help: boolean | undefined;
  let flags: Flags;
  try {
    ({
      positionals,
      values: { help, ...flags },
    } = parseArgs({ args: [...argv], options, allowPositionals: true }));
  } catch (e) {
    if (!(e as { code?: string }).code?.startsWith("ERR_PARSE_ARGS_")) throw e;
    return usageError(io, (e as Error).message);
  }
  if (help) {
    io.stdout.write(usage);
    return 0;
  }

  const [noun, verb, ...args] = positionals;
  const command = commands[`${noun} ${verb}`];
  if (!command) {
    return usageError(
      io,
      noun === undefined
        ? "missing command"
        : `unknown command '${positionals.slice(0, 2).join(" ")}'`,
    );
  }

  try {
    for (const flag of Object.keys(flags)) {
      if (!command.flags.includes(flag as keyof Flags)) {
        throw new UsageError(`'${noun} ${verb}' takes no --${flag}`);
      }
    }
    const input = command.parse(args, flags);
    const db = openDatabase(
      existingDatabase(loadDatabaseConfig(io.env ?? process.env).DATABASE_PATH),
    );
    try {
      migrate(db);
      command.run(db, input, io);
    } finally {
      db.$client.close();
    }
    return 0;
  } catch (e) {
    if (e instanceof UsageError || e instanceof ValidationError) {
      return usageError(io, e.message);
    }
    io.stderr.write(`trail: ${(e as Error).message}\n`);
    return 1;
  }
}

/** The path, refused when no file is there, so a mistyped DATABASE_PATH can't mint keys into a new empty database. */
function existingDatabase(path: string): string {
  if (!existsSync(path)) {
    throw new Error(
      `no database at ${resolve(path)}: set DATABASE_PATH to the server's database file (/data/trail.db on Fly) and retry; the server creates the file on its first start`,
    );
  }
  return path;
}

function usageError(io: CliIo, message: string): number {
  io.stderr.write(`trail: ${message}\n${usage}`);
  return 2;
}

function oneArg(args: readonly string[], name: string): string {
  if (args.length === 0) throw new UsageError(`missing <${name}>`);
  if (args.length > 1) {
    throw new UsageError(
      `expected one <${name}>, got ${args.length}; quote a value containing spaces`,
    );
  }
  return args[0] as string;
}

interface Command<T> {
  flags: readonly (keyof Flags)[];
  parse(args: readonly string[], flags: Flags): T;
  run(db: Db, input: T, io: CliIo): void;
}

/** "all products" only on an unrestricted key; `-` on a key limited to projects alone. */
const productsCell = (scope: KeyScopeView) =>
  scope.products === null ? "all products" : scope.products.join(",") || "-";
const projectsCell = (scope: KeyScopeView) => scope.projects?.join(",") || "-";
const actionsCell = (scope: KeyScopeView) =>
  scope.inboxOnly ? "inbox only" : (scope.actions?.join(",") ?? "all actions");
/** `send/all`, `reply_only/scoped`, with any named bots after a `+`. */
const messagingCell = ({ messaging }: KeyScopeView) => {
  const bots = messaging.bots
    .map((name) => (/[",]/.test(name) ? JSON.stringify(name) : name))
    .join(",");
  return `${messaging.mode}/${messaging.peers}${bots ? `+${bots}` : ""}`;
};
const isDefaultMessaging = (scope: KeyScopeView) =>
  scope.messaging.mode === "send" &&
  scope.messaging.peers === "all" &&
  scope.messaging.bots.length === 0;

/** `scope  products ATL; projects recon; all actions; messaging send/all`, naming only the lists the key has. */
function scopeLine(scope: KeyScopeView): string {
  if (scope.inboxOnly) {
    return `scope  inbox only; messaging ${messagingCell(scope)}\n`;
  }
  const reach =
    scope.products === null
      ? ["all products"]
      : [
          ...(scope.products.length > 0
            ? [`products ${productsCell(scope)}`]
            : []),
          ...(scope.projects?.length
            ? [`projects ${projectsCell(scope)}`]
            : []),
        ];
  const actions = scope.actions
    ? `actions ${actionsCell(scope)}`
    : actionsCell(scope);
  return `scope  ${[...reach, actions, `messaging ${messagingCell(scope)}`].join("; ")}\n`;
}

const isUnscoped = (scope: KeyScopeView) =>
  scope.products === null &&
  scope.actions === null &&
  isDefaultMessaging(scope);

/**
 * The actor and key lines on stdout, or with --key-only the key alone and the
 * actor on stderr. A scoped key adds a scope line on the actor line's stream,
 * and a bot made a product's owner an owner line; otherwise nothing more.
 */
function printKey(
  db: Db,
  io: CliIo,
  created: { actor: { id: string }; key: string; product?: string },
  keyOnly: boolean,
): void {
  const listed = listKeys(db).find(
    (k) => k.prefix === created.key.slice(6, 14),
  );
  const scope =
    listed && !isUnscoped(listed.scope) ? scopeLine(listed.scope) : "";
  const owner =
    created.product === undefined ? "" : `owner  of ${created.product}\n`;
  if (keyOnly) {
    io.stdout.write(`${created.key}\n`);
    io.stderr.write(`actor  ${created.actor.id}\n${scope}${owner}`);
  } else {
    io.stdout.write(
      `actor  ${created.actor.id}\nkey    ${created.key}\n${scope}${owner}`,
    );
  }
  if (
    created.product !== undefined &&
    listed?.scope.products != null &&
    !listed.scope.products.includes(created.product)
  ) {
    io.stderr.write(
      `trail: this key's scope doesn't list ${created.product}, so with this key the bot reaches at most the items its projects hold there\n`,
    );
  }
  io.stderr.write("store this key now: it can't be shown again\n");
}

const listFlagExample = {
  products: "ATL,BTA",
  projects: "recon,launch-q4",
  actions: "read,issues",
  "messaging-bots": "ivy,tara",
};

/** The comma-separated value of a list flag; a blank entry is refused here, before the database opens. */
function listFlag(
  flag: keyof typeof listFlagExample,
  value: string | undefined,
): string[] | undefined {
  if (value === undefined) return undefined;
  const items = value.split(",").map((item) => item.trim());
  if (items.some((item) => item === "")) {
    throw new UsageError(
      `--${flag} takes a comma-separated list with no blank entries, like --${flag}=${listFlagExample[flag]}`,
    );
  }
  return items;
}

function scopeFlags(flags: Flags): KeyScopeInput {
  const products = listFlag("products", flags.products);
  const projects = listFlag("projects", flags.projects);
  const actions = listFlag("actions", flags.actions);
  const messagingBots = listFlag("messaging-bots", flags["messaging-bots"]);
  const messaging =
    flags["messaging-mode"] !== undefined ||
    flags["messaging-peers"] !== undefined ||
    messagingBots !== undefined
      ? {
          ...(flags["messaging-mode"] !== undefined && {
            mode: flags["messaging-mode"],
          }),
          ...(flags["messaging-peers"] !== undefined && {
            peers: flags["messaging-peers"],
          }),
          ...(messagingBots && { bots: messagingBots }),
        }
      : undefined;
  return {
    ...(flags["inbox-only"] && { inboxOnly: true }),
    ...(products && { products }),
    ...(projects && { projects }),
    ...(actions && { actions }),
    ...(messaging && { messaging }),
  };
}

/**
 * Refuses product keys passed as project slugs, naming the flag that takes
 * them; --projects was once an alias of --products. Slugs are lowercase, so
 * an entry is a product key when a product has or had it, in any case, and no
 * project has it as its slug.
 */
function refuseProductKeys(
  db: Db,
  flag: string,
  productFlag: string,
  slugs: readonly string[] | undefined,
): void {
  if (!slugs?.length) return;
  const productKeys = productIdsByKey(db, slugs);
  const projectSlugs = new Set(
    db
      .select({ slug: project.slug })
      .from(project)
      .where(inArray(project.slug, [...slugs]))
      .all()
      .map((p) => p.slug),
  );
  const keys = [
    ...new Set(
      slugs
        .filter((s) => !projectSlugs.has(s))
        .map((s) => s.toUpperCase())
        .filter((k) => productKeys.has(k)),
    ),
  ];
  if (keys.length > 0) {
    throw new UsageError(
      `${flag} takes project slugs; ${andList(keys)} ${keys.length === 1 ? "is a product key" : "are product keys"}: pass ${keys.length === 1 ? "it" : "them"} with ${productFlag}`,
    );
  }
}

/** The product key --owner-of names; a blank one is refused here, before the database opens. */
function ownerOfFlag(flags: Flags): string | undefined {
  const key = flags["owner-of"]?.trim();
  if (key === "") {
    throw new UsageError("--owner-of takes a product's key, like ATL");
  }
  return key;
}

const botCreate: Command<{
  name: string;
  label?: string;
  scope: KeyScopeInput;
  ownerOf?: string;
  keyOnly: boolean;
}> = {
  flags: [
    "label",
    "inbox-only",
    "products",
    "projects",
    "actions",
    "messaging-mode",
    "messaging-peers",
    "messaging-bots",
    "owner-of",
    "key-only",
  ],
  parse: (args, flags) => ({
    name: oneArg(args, "name"),
    label: flags.label,
    scope: scopeFlags(flags),
    ownerOf: ownerOfFlag(flags),
    keyOnly: flags["key-only"] === true,
  }),
  run(db, { name, label, scope, ownerOf, keyOnly }, io) {
    refuseProductKeys(db, "--projects", "--products", scope.projects);
    const created =
      ownerOf === undefined
        ? createBot(db, name, { label, scope })
        : mintOwnerOf(db, ownerOf, (tx) =>
            createBotTx(tx, name, { label, scope }),
          );
    printKey(db, io, created, keyOnly);
  },
};

const keyCreate: Command<{
  bot: string;
  scope: KeyScopeInput;
  ownerOf?: string;
  keyOnly: boolean;
}> = {
  flags: [
    "inbox-only",
    "products",
    "projects",
    "actions",
    "messaging-mode",
    "messaging-peers",
    "messaging-bots",
    "owner-of",
    "key-only",
  ],
  parse: (args, flags) => ({
    bot: oneArg(args, "bot-id-or-label"),
    scope: scopeFlags(flags),
    ownerOf: ownerOfFlag(flags),
    keyOnly: flags["key-only"] === true,
  }),
  run(db, { bot, scope, ownerOf, keyOnly }, io) {
    refuseProductKeys(db, "--projects", "--products", scope.projects);
    const created =
      ownerOf === undefined
        ? createKey(db, bot, scope)
        : mintOwnerOf(db, ownerOf, (tx) => createKeyTx(tx, bot, scope));
    printKey(db, io, created, keyOnly);
  },
};

const keyList: Command<null> = {
  flags: [],
  parse(args) {
    if (args.length > 0) throw new UsageError("'key list' takes no arguments");
    return null;
  },
  run(db, _, io) {
    const rows = [
      [
        "prefix",
        "actor",
        "name",
        "label",
        "created",
        "revoked",
        "products",
        "projects",
        "actions",
        "messaging",
      ],
      ...listKeys(db).map((k) => [
        k.prefix,
        k.actorId,
        k.displayName,
        k.label ?? "-",
        k.createdAt.toISOString(),
        k.revokedAt?.toISOString() ?? "-",
        productsCell(k.scope),
        projectsCell(k.scope),
        actionsCell(k.scope),
        messagingCell(k.scope),
      ]),
    ];
    printTable(io, rows);
  },
};

// a bare prefix, or anything starting `trail_<prefix>` — the full key or a truncated paste of it
const prefixPattern = /^(?:trail_)?([0-9a-f]{8})(?:_|$)/;

function prefixArg(args: readonly string[]): string {
  const prefix = prefixPattern.exec(oneArg(args, "prefix"))?.[1];
  if (prefix === undefined) {
    throw new UsageError(
      "<prefix> must be 8 hex characters, or a key starting trail_<prefix>_",
    );
  }
  return prefix;
}

const keyReplace: Command<{ prefix: string; keyOnly: boolean }> = {
  flags: ["key-only"],
  parse: (args, flags) => ({
    prefix: prefixArg(args),
    keyOnly: flags["key-only"] === true,
  }),
  run(db, { prefix, keyOnly }, io) {
    printKey(db, io, replaceKey(db, prefix), keyOnly);
    io.stderr.write(
      `trail: the old key still works: once the bot uses the new one, run \`trail key revoke ${prefix}\`\n`,
    );
  },
};

const keyLinkInvite: Command<string> = {
  flags: [],
  parse: prefixArg,
  run(db, prefix, io) {
    const { actorId, invite, linked } = linkKeyInvite(db, prefix);
    io.stdout.write(
      `${linked ? "linked" : "already linked:"} trail_${prefix} (actor ${actorId}) to invite ${invite.id} (${invite.name})\n`,
    );
  },
};

const keyRevoke: Command<string> = {
  flags: [],
  parse: prefixArg,
  run(db, prefix, io) {
    const revoked = revokeKey(db, prefix);
    const { actorId, revokedAt, stopped } = revoked;
    io.stdout.write(
      `revoked trail_${prefix} (actor ${actorId}) at ${revokedAt.toISOString()}\n`,
    );
    if (stopped.length === 0) return;
    // the origin only: a webhook URL's path or query may carry the receiver's secret
    for (const hook of stopped) {
      io.stdout.write(
        `stopped webhook ${hook.id} (${hook.kind}) to ${new URL(hook.url).origin}\n`,
      );
    }
    const activityStopped = stopped.some((hook) => hook.kind === "activity");
    if (!revoked.liveKeysLeft) {
      // the hint names messaging peers by id: a display name can hold spaces or a comma
      const peerNames = revoked.scope.messaging.bots;
      const idByName = new Map(
        (peerNames.length
          ? db
              .select({ id: actor.id, displayName: actor.displayName })
              .from(actor)
              .where(
                and(
                  eq(actor.kind, "bot"),
                  inArray(actor.displayName, peerNames),
                ),
              )
              .all()
          : []
        ).map((b) => [b.displayName, b.id] as const),
      );
      const peerIds = peerNames.map((name) => idByName.get(name) ?? name);
      io.stderr.write(
        `trail: this bot has no live key left: mint one first with \`trail key create ${revoked.label ?? actorId}${scopeFlagsOf(revoked.scope, peerIds)}\`\n`,
      );
    } else if (!revoked.liveKeyCanRead && activityStopped) {
      // update_webhook and rotate_webhook_secret refuse every remaining key on an activity webhook
      io.stderr.write(
        "trail: none of this bot's live keys has the read action, and moving an activity webhook needs one\n",
      );
    }
    io.stderr.write(
      `trail: to move a webhook to another key, call update_webhook (PATCH /api/v1/webhooks/{id}) or rotate_webhook_secret with that key${activityStopped ? ", which needs the read action for an activity webhook" : ""} (the key checked becomes the one that last changed the webhook)\n`,
    );
  },
};

/**
 * `scope` as the `key create` flags that mint it, each led by a space; none
 * for an unrestricted key with every action. Messaging peers go by actor id
 * (`peerIds`, in the view's name order), never by display name.
 */
function scopeFlagsOf(scope: KeyScopeView, peerIds: string[]): string {
  const reach = scope.inboxOnly
    ? ["--inbox-only"]
    : [
        scope.products?.length && `--products ${scope.products.join(",")}`,
        scope.projects?.length && `--projects ${scope.projects.join(",")}`,
        scope.actions?.length && `--actions ${scope.actions.join(",")}`,
      ];
  return [
    ...reach,
    scope.messaging.mode !== "send" &&
      `--messaging-mode ${scope.messaging.mode}`,
    scope.messaging.peers !== "all" &&
      `--messaging-peers ${scope.messaging.peers}`,
    peerIds.length > 0 && `--messaging-bots ${peerIds.join(",")}`,
  ]
    .filter(Boolean)
    .map((flag) => ` ${flag}`)
    .join("");
}

const scopeEditFlags = {
  "add-product": "addProducts",
  "remove-product": "removeProducts",
  "add-project": "addProjects",
  "remove-project": "removeProjects",
} as const satisfies Partial<Record<keyof Flags, keyof KeyScopeEdit>>;

const keyScope: Command<{ prefix: string; edit: KeyScopeEdit }> = {
  flags: Object.keys(scopeEditFlags) as (keyof typeof scopeEditFlags)[],
  parse(args, flags) {
    const prefix = prefixArg(args);
    const edit: KeyScopeEdit = {};
    for (const [flag, field] of Object.entries(scopeEditFlags)) {
      const values = flags[flag as keyof typeof scopeEditFlags];
      if (values === undefined) continue;
      if (values.some((v) => v.trim() === "")) {
        throw new UsageError(`--${flag} takes a non-blank value`);
      }
      edit[field] = values.map((v) => v.trim());
    }
    if (Object.keys(edit).length === 0) {
      throw new UsageError(
        "'key scope' needs --add-product, --remove-product, --add-project or --remove-project",
      );
    }
    return { prefix, edit };
  },
  run(db, { prefix, edit }, io) {
    refuseProductKeys(db, "--add-project", "--add-product", edit.addProjects);
    refuseProductKeys(
      db,
      "--remove-project",
      "--remove-product",
      edit.removeProjects,
    );
    const before = listKeys(db).find(
      (k) => k.prefix === prefix && k.revokedAt === null,
    )?.scope;
    let after: KeyScopeView;
    try {
      after = editKeyScope(db, prefix, edit);
    } catch (e) {
      const adds = Boolean(edit.addProducts || edit.addProjects);
      // with no adds, or on an unrestricted or inbox-only key, the refusal is the key's state, not the values sent: exit 1
      if (
        e instanceof ValidationError &&
        (!adds ||
          (before !== undefined &&
            (before.products === null || before.inboxOnly)))
      ) {
        throw new Error(e.message);
      }
      throw e;
    }
    io.stdout.write(scopeLine(after));
    if (JSON.stringify(after) === JSON.stringify(before)) {
      io.stderr.write(
        "trail: nothing changed: the key already reaches what was added and not what was removed\n",
      );
    }
  },
};

const botRename: Command<{ bot: string; name: string }> = {
  flags: [],
  parse(args) {
    if (args.length === 0)
      throw new UsageError("missing <bot-id-label-or-name>");
    if (args.length === 1) throw new UsageError("missing <new name>");
    // an unquoted multi-word name arrives as several arguments
    return { bot: args[0] as string, name: args.slice(1).join(" ") };
  },
  run(db, { bot, name }, io) {
    const renamed = renameBot(db, bot, name);
    io.stdout.write(
      `actor  ${renamed.id}\nfrom   ${renamed.oldName}\nto     ${renamed.newName}\n`,
    );
  },
};

const botTitle: Command<{ bot: string; title: string | null }> = {
  flags: ["clear"],
  parse(args, flags) {
    if (args.length === 0)
      throw new UsageError("missing <bot-id-label-or-name>");
    const [bot, ...words] = args as [string, ...string[]];
    if (flags.clear) {
      if (words.length > 0) {
        throw new UsageError("'bot title --clear' takes no <title>");
      }
      return { bot, title: null };
    }
    if (words.length === 0) {
      throw new UsageError("missing <title>, or --clear to remove it");
    }
    // an unquoted multi-word title arrives as several arguments
    return { bot, title: words.join(" ") };
  },
  run(db, { bot, title }, io) {
    const set = setBotTitle(db, bot, title);
    io.stdout.write(
      `actor  ${set.id}\nfrom   ${set.oldTitle ?? "-"}\nto     ${set.newTitle ?? "-"}\n`,
    );
  },
};

/** The file's bytes, or stdin's for `-`. */
function readBytes(file: string): Buffer {
  try {
    return readFileSync(file === "-" ? 0 : file);
  } catch (e) {
    throw new Error(
      `can't read ${file === "-" ? "stdin" : file}: ${(e as Error).message}`,
    );
  }
}

const botPhoto: Command<{ bot: string; file: string | null }> = {
  flags: ["clear"],
  parse(args, flags) {
    if (args.length === 0)
      throw new UsageError("missing <bot-id-label-or-name>");
    if (args.length > 2) {
      throw new UsageError(
        `expected <bot-id-label-or-name> <file>, got ${args.length} arguments; quote a value containing spaces`,
      );
    }
    const [bot, file] = args as [string, string | undefined];
    if (flags.clear) {
      if (file !== undefined) {
        throw new UsageError("'bot photo --clear' takes no <file>");
      }
      return { bot, file: null };
    }
    if (file === undefined) {
      throw new UsageError("missing <file>, or --clear to remove the photo");
    }
    return { bot, file };
  },
  run(db, { bot, file }, io) {
    const set = setBotPhoto(db, bot, file === null ? null : readBytes(file));
    if (set.oldPhotoUrl === null && set.newPhotoUrl === null) {
      io.stdout.write(
        `actor  ${set.id}\n${set.name} has no photo: nothing to clear\n`,
      );
      return;
    }
    io.stdout.write(
      `actor  ${set.id}\nname   ${set.name}\nfrom   ${set.oldPhotoUrl ?? "-"}\nto     ${set.newPhotoUrl ?? "-"}\n`,
    );
  },
};

const botLabel: Command<{ bot: string; label: string | null }> = {
  flags: ["clear"],
  parse(args, flags) {
    if (args.length === 0)
      throw new UsageError("missing <bot-id-label-or-name>");
    if (args.length > 2) {
      throw new UsageError(
        `expected <bot-id-label-or-name> <agent-id>, got ${args.length} arguments; quote a value containing spaces`,
      );
    }
    const [bot, label] = args as [string, string | undefined];
    if (flags.clear) {
      if (label !== undefined) {
        throw new UsageError("'bot label --clear' takes no <agent-id>");
      }
      return { bot, label: null };
    }
    if (label === undefined) {
      throw new UsageError("missing <agent-id>, or --clear to remove it");
    }
    return { bot, label };
  },
  run(db, { bot, label }, io) {
    const set = setBotLabel(db, bot, label);
    io.stdout.write(
      `actor  ${set.id}\nname   ${set.name}\nfrom   ${set.oldLabel ?? "-"}\nto     ${set.newLabel ?? "-"}\n`,
    );
  },
};

const botHandler: Command<{ bot: string; email: string | null }> = {
  flags: ["clear"],
  parse(args, flags) {
    if (args.length === 0)
      throw new UsageError("missing <bot-id-label-or-name>");
    if (args.length > 2) {
      throw new UsageError(
        `expected <bot-id-label-or-name> <email>, got ${args.length} arguments; quote a value containing spaces`,
      );
    }
    const [bot, email] = args as [string, string | undefined];
    if (flags.clear) {
      if (email !== undefined) {
        throw new UsageError("'bot handler --clear' takes no <email>");
      }
      return { bot, email: null };
    }
    if (email === undefined) {
      throw new UsageError("missing <email>, or --clear to remove the handler");
    }
    return { bot, email };
  },
  run(db, { bot, email }, io) {
    const set = setBotHandler(db, bot, email);
    if (set.from === null && set.to === null) {
      io.stdout.write(
        `actor  ${set.id}\n${set.name} has no handler: nothing to clear\n`,
      );
      return;
    }
    const person = (h: HandlerView | null) =>
      h === null ? "-" : `${h.name} <${h.email}>`;
    io.stdout.write(
      `actor  ${set.id}\nfrom   ${person(set.from)}\nto     ${person(set.to)}\n`,
    );
  },
};

/** Rows as columns padded to their widest cell, the last left unpadded. */
function printTable(io: CliIo, rows: string[][]): void {
  const widths = rows[0]?.map((_, i) =>
    Math.max(...rows.map((r) => (r[i] as string).length)),
  ) as number[];
  for (const row of rows) {
    const cells = row.map((cell, i) =>
      i === row.length - 1 ? cell : cell.padEnd(widths[i] as number),
    );
    io.stdout.write(`${cells.join("  ")}\n`);
  }
}

const inviteList: Command<null> = {
  flags: [],
  parse(args) {
    if (args.length > 0) {
      throw new UsageError("'invite list' takes no arguments");
    }
    return null;
  },
  run(db, _, io) {
    printTable(io, [
      ["id", "name", "limit", "expires", "joined", "revoked"],
      ...listServerInvites(db).map((i) => [
        i.id,
        i.name,
        i.maxBots === null ? "none" : String(i.maxBots),
        i.expiresAt.toISOString(),
        String(i.joinedCount),
        i.revokedAt === null ? "no" : "yes",
      ]),
    ]);
  },
};

const inviteRevoke: Command<{ id: string; keys: boolean }> = {
  flags: ["keys"],
  parse: (args, flags) => ({
    id: oneArg(args, "id"),
    keys: flags.keys === true,
  }),
  run(db, { id, keys }, io) {
    const invite = revokeServerInvite(db, id);
    io.stdout.write(
      `revoked invite ${invite.id} (${invite.name}) at ${invite.revokedAt?.toISOString()}\n`,
    );
    if (keys) {
      const { revoked } = revokeServerInviteKeys(db, id);
      io.stdout.write(
        `revoked ${revoked} joined key${revoked === 1 ? "" : "s"}\n`,
      );
      return;
    }
    const live = invite.bots.filter((b) => b.revokedAt === null).length;
    if (live > 0) {
      io.stderr.write(
        `trail: ${live} key${live === 1 ? "" : "s"} that joined through it still work${live === 1 ? "s" : ""}: run this again with --keys to revoke ${live === 1 ? "it" : "them"} too\n`,
      );
    }
  },
};

/** `GitHub (@ada)` or `email link`, and whether they have done it yet. */
const signInCell = (p: PersonListing) =>
  `${p.signsInWith === "email" ? "email link" : p.githubLogin === null ? "GitHub" : `GitHub (@${p.githubLogin})`}${p.signedIn ? "" : ", not signed in yet"}`;

const peopleList: Command<null> = {
  flags: [],
  parse(args) {
    if (args.length > 0) {
      throw new UsageError("'people list' takes no arguments");
    }
    return null;
  },
  run(db, _, io) {
    printTable(io, [
      ["name", "email on file", "signs in with"],
      ...listPeople(db).map((p) => [
        p.name ?? (p.signedIn ? "(name is an address)" : "(not known yet)"),
        p.emailOnFile ? "yes" : "no",
        signInCell(p),
      ]),
    ]);
  },
};

const messagesList: Command<null> = {
  flags: [],
  parse(args) {
    if (args.length > 0) {
      throw new UsageError("'messages list' takes no arguments");
    }
    return null;
  },
  run(db, _, io) {
    printTable(io, [
      ["bot", "bot", "messages", "last"],
      ...listConversations(db).map(({ bots: [a, b], messageCount, lastAt }) => [
        a.name,
        b.name,
        String(messageCount),
        lastAt.toISOString(),
      ]),
    ]);
  },
};

const messagesShow: Command<[string, string]> = {
  flags: [],
  parse: (args) =>
    twoArgs(args, "bot-id-label-or-name", "bot-id-label-or-name"),
  run(db, refs, io) {
    db.transaction((tx) => {
      const [a, b] = refs.map((ref) =>
        botByRef(tx, ref, "only bots message each other"),
      ) as [Actor, Actor];
      if (a.id === b.id) {
        throw new UsageError(
          `both arguments name ${a.displayName}: name the two bots of a conversation`,
        );
      }
      const messages = conversationMessages(tx, a.id, b.id);
      if (messages.length === 0) {
        io.stderr.write(
          `trail: no messages between ${a.displayName} and ${b.displayName}\n`,
        );
      }
      for (const m of messages) {
        const line = {
          id: m.id,
          createdAt: m.createdAt,
          from: m.from.name,
          to: m.to.name,
          threadId: m.threadId,
          replyTo: m.replyToId,
          expectsReply: m.expectsReply,
          readAt: m.readAt,
          text: m.text,
        };
        io.stdout.write(`${JSON.stringify(line)}\n`);
      }
    });
  },
};

const productsOwners: Command<null> = {
  flags: [],
  parse(args) {
    if (args.length > 0) {
      throw new UsageError("'products owners' takes no arguments");
    }
    return null;
  },
  run(db, _, io) {
    printTable(io, [
      ["product", "owner"],
      ...listProductOwners(db).map((r) => [r.key, r.owner ?? "none"]),
    ]);
  },
};

function printChange(io: CliIo, change: ProductChange): void {
  io.stdout.write(
    `product  ${change.key}\nfrom     ${change.from ?? "-"}\nto       ${change.to}\n`,
  );
}

function twoArgs(
  args: readonly string[],
  first: string,
  second: string,
): [string, string] {
  if (args.length === 0) throw new UsageError(`missing <${first}>`);
  if (args.length === 1) throw new UsageError(`missing <${second}>`);
  if (args.length > 2) {
    throw new UsageError(
      `expected <${first}> <${second}>, got ${args.length} arguments; quote a value containing spaces`,
    );
  }
  return [args[0] as string, args[1] as string];
}

const productsSetOwner: Command<{ key: string; bot: string | null }> = {
  flags: ["clear"],
  parse(args, flags) {
    if (flags.clear) {
      if (args.length === 0) throw new UsageError("missing <key>");
      if (args.length > 1) {
        throw new UsageError(
          "'products set-owner --clear' takes no <bot-id-label-or-name>",
        );
      }
      return { key: args[0] as string, bot: null };
    }
    const [key, bot] = twoArgs(args, "key", "bot-id-label-or-name");
    return { key, bot };
  },
  run(db, { key, bot }, io) {
    if (bot !== null) {
      printChange(io, setProductOwner(db, key, bot));
      return;
    }
    const cleared = clearProductOwner(db, key);
    io.stdout.write(
      cleared.from === null
        ? `product  ${cleared.key}\n${cleared.key} has no owner: nothing to clear\n`
        : `product  ${cleared.key}\nfrom     ${cleared.from}\nto       -\n`,
    );
  },
};

const productsSetRepo: Command<[string, string]> = {
  flags: [],
  parse: (args) => twoArgs(args, "key", "url"),
  run(db, [key, url], io) {
    printChange(io, setProductRepo(db, key, url));
  },
};

// method syntax in Command keeps run() bivariant, so each command keeps its own input type
const commands: Record<string, Command<unknown> | undefined> = {
  "bot create": botCreate,
  "bot rename": botRename,
  "bot title": botTitle,
  "bot photo": botPhoto,
  "bot label": botLabel,
  "bot handler": botHandler,
  "key create": keyCreate,
  "key link-invite": keyLinkInvite,
  "key list": keyList,
  "key replace": keyReplace,
  "key revoke": keyRevoke,
  "key scope": keyScope,
  "invite list": inviteList,
  "invite revoke": inviteRevoke,
  "people list": peopleList,
  "messages list": messagesList,
  "messages show": messagesShow,
  "products owners": productsOwners,
  "products set-owner": productsSetOwner,
  "products set-repo": productsSetRepo,
};

function isMain(): boolean {
  const script = process.argv[1];
  if (script === undefined) return false;
  try {
    return (
      realpathSync(script) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isMain()) {
  // a reader that stops early (`| head`) is not a failure
  process.stdout.on("error", (e: NodeJS.ErrnoException) => {
    if (e.code !== "EPIPE") throw e;
    process.exitCode = 0;
  });
  // exitCode, not exit(): lets piped stdout drain
  process.exitCode = runCli(process.argv.slice(2), {
    stdout: process.stdout,
    stderr: process.stderr,
  });
}
