import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  type ApiKeyAction,
  actor,
  apiKey,
  apiKeyActions,
  apiKeyMessagePeer,
  apiKeyProduct,
  apiKeyProject,
  invite,
  type MessagingMode,
  type MessagingPeerScope,
  messagingModes,
  messagingPeerScopes,
  product,
  project,
  projectProduct,
  serverInvite,
  type WebhookSubscriptionKind,
  webhookSubscription,
} from "../db/schema.js";
import { ConflictError, NotFoundError, ValidationError } from "./errors.js";
import { clearActorPhoto, photoUrlOf, setActorPhoto } from "./photos.js";
import { productIdsByKey } from "./product-keys.js";
import type { Tx } from "./tx.js";
import { validBotTitle } from "./validate.js";

export type Actor = typeof actor.$inferSelect;

/**
 * What a key may reach. `products` is null only on an unrestricted key, one
 * with neither products nor projects; a key limited to projects alone has
 * `products: []`. `actions` null is every action.
 */
export type KeyMessaging = {
  mode: MessagingMode;
  peers: MessagingPeerScope;
  /** by id and name, A to Z by name */
  bots: { id: string; name: string }[];
};

export const defaultMessaging = (): KeyMessaging => ({
  mode: "send",
  peers: "all",
  bots: [],
});

export type KeyScope = {
  /** by id and key, A to Z by key */
  products: { id: string; key: string }[] | null;
  /** by id and slug, A to Z by slug; empty for none */
  projects: { id: string; slug: string }[];
  /** in `apiKeyActions` order */
  actions: ApiKeyAction[] | null;
  /** true when limited to messaging, bots and inbox webhooks */
  inboxOnly?: true;
  messaging?: KeyMessaging;
};

/** A bot as one of its keys authenticates it: the bot, that key's id and its scope. */
export type KeyActor = Actor & { keyId: string; scope: KeyScope };

/** A key's scope as a person or bot reads it: products by key, projects by slug, both null on an unrestricted key. */
export type KeyScopeView = {
  products: string[] | null;
  projects: string[] | null;
  actions: ApiKeyAction[] | null;
  inboxOnly?: true;
  messaging: {
    mode: MessagingMode;
    peers: MessagingPeerScope;
    bots: string[];
  };
};

/**
 * The scope to mint a key with: product keys in any case, project slugs and
 * actions. Products and projects both left out is a key that reaches
 * everything; actions left out is every action.
 */
export type KeyScopeInput = {
  inboxOnly?: boolean;
  products?: string[];
  projects?: string[];
  actions?: string[];
  messaging?: {
    mode?: string;
    peers?: string;
    bots?: string[];
  };
};

/** True when a key with these actions has the read action; null actions is every action. Inbox-only keys never read products or projects. */
export const canRead = (key: {
  actions: ApiKeyAction[] | null;
  inboxOnly?: boolean;
}) => (key.inboxOnly ? false : (key.actions?.includes("read") ?? true));

const messagingView = (scope: KeyScope) => {
  const m = scope.messaging ?? defaultMessaging();
  return { mode: m.mode, peers: m.peers, bots: m.bots.map((b) => b.name) };
};

export const scopeView = (scope: KeyScope): KeyScopeView =>
  scope.inboxOnly
    ? {
        products: [],
        projects: [],
        actions: [],
        inboxOnly: true,
        messaging: messagingView(scope),
      }
    : scope.products === null
      ? {
          products: null,
          projects: null,
          actions: scope.actions,
          messaging: messagingView(scope),
        }
      : {
          products: scope.products.map((p) => p.key),
          projects: scope.projects.map((p) => p.slug),
          actions: scope.actions,
          messaging: messagingView(scope),
        };

// trail_<8 hex prefix>_<43 base64url chars of 32 random bytes>; hex keeps `_` out of the prefix
const keyPattern = /^trail_([0-9a-f]{8})_[A-Za-z0-9_-]{43}$/;

const sha256 = (key: string) => createHash("sha256").update(key).digest();

function labelOf(raw: string): string {
  const label = raw.trim();
  if (label === "") throw new ValidationError("label must not be empty");
  return label;
}

function displayNameOf(displayName: string): string {
  const name = displayName.trim();
  if (name === "") throw new ValidationError("display name must not be empty");
  return name;
}

/** "a", "a and b", "a, b and c" */
export const andList = (items: readonly string[]) =>
  items.length < 2
    ? items.join("")
    : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

function validActions(raw: string[] | undefined): ApiKeyAction[] | null {
  if (raw === undefined) return null;
  if (raw.length === 0) {
    throw new ValidationError(
      "actions must name at least one action: leave it out for a key with every action",
    );
  }
  const wanted = new Set(raw.map((a) => a.trim()));
  for (const action of wanted) {
    if (!(apiKeyActions as readonly string[]).includes(action)) {
      throw new ValidationError(
        `unknown action "${action}": a key's actions are ${andList(apiKeyActions)}`,
      );
    }
  }
  return apiKeyActions.filter((a) => wanted.has(a));
}

/**
 * The ids of the products with these keys; null for a list left out. With
 * `listExisting` false the refused keys are named but the products that exist
 * are not, for callers that hold no key.
 */
function productIdsOf(
  tx: Tx,
  keys: string[] | undefined,
  listExisting = true,
): string[] | null {
  if (keys === undefined) return null;
  if (keys.length === 0) {
    throw new ValidationError(
      "products must name at least one product: leave it out for a key that reaches every product",
    );
  }
  const wanted = [...new Set(keys.map((k) => k.trim().toUpperCase()))];
  const found = productIdsByKey(tx, wanted);
  const unknown = wanted.filter((k) => !found.has(k));
  if (unknown.length > 0) {
    if (!listExisting) {
      throw new ValidationError(
        `no product ${unknown.join(", ")}: scope the key to a product that exists`,
      );
    }
    const existing = tx
      .select({ key: product.key })
      .from(product)
      .orderBy(asc(product.key))
      .all()
      .map((p) => p.key);
    throw new ValidationError(
      `no product ${unknown.join(", ")}: ${
        existing.length === 0
          ? "there is no product yet, so leave products out"
          : `scope the key to products that exist, which are ${existing.join(", ")}`
      }`,
    );
  }
  return [...new Set(found.values())];
}

/**
 * The ids of the projects with these slugs; null for a list left out. With
 * `listExisting` false the refused slugs are named but the projects that exist
 * are not, for callers that hold no key.
 */
function projectIdsOf(
  tx: Tx,
  slugs: string[] | undefined,
  listExisting = true,
): string[] | null {
  if (slugs === undefined) return null;
  if (slugs.length === 0) {
    throw new ValidationError(
      "projects must name at least one project: leave it out for a key that isn't limited to projects",
    );
  }
  const wanted = [...new Set(slugs.map((s) => s.trim()))];
  const found = tx
    .select({ id: project.id, slug: project.slug })
    .from(project)
    .where(inArray(project.slug, wanted))
    .all();
  const unknown = wanted.filter((s) => !found.some((p) => p.slug === s));
  if (unknown.length > 0) {
    if (!listExisting) {
      throw new ValidationError(
        `no project ${unknown.join(", ")}: scope the key to a project that exists, by slug`,
      );
    }
    const existing = tx
      .select({ slug: project.slug })
      .from(project)
      .orderBy(asc(project.slug))
      .all()
      .map((p) => p.slug);
    throw new ValidationError(
      `no project ${unknown.join(", ")}: ${
        existing.length === 0
          ? "there is no project yet, so leave projects out"
          : `scope the key to projects that exist, by slug, which are ${existing.join(", ")}`
      }`,
    );
  }
  return found.map((p) => p.id);
}

/** The bot ids these refs name, by id, label or name ignoring the case of A-Z. */
function botIdsOf(tx: Tx, refs: string[] | undefined): string[] {
  if (!refs?.length) return [];
  const wanted = [...new Set(refs.map((r) => r.trim()).filter(Boolean))];
  const ids: string[] = [];
  for (const ref of wanted) {
    const byId = tx
      .select({ id: actor.id, kind: actor.kind })
      .from(actor)
      .where(eq(actor.id, ref))
      .get();
    if (byId) {
      if (byId.kind !== "bot") {
        throw new ValidationError(
          `messaging bots names ${ref}, which is a person: name bots only`,
        );
      }
      ids.push(byId.id);
      continue;
    }
    const matches = tx
      .select({ id: actor.id })
      .from(actor)
      .where(
        and(
          eq(actor.kind, "bot"),
          or(
            eq(actor.label, ref),
            sql`lower(${actor.displayName}) = lower(${ref})`,
          ),
        ),
      )
      .all();
    if (matches.length === 0) {
      throw new ValidationError(
        `no bot ${ref} for messaging bots: name an existing bot by name, label or id`,
      );
    }
    if (matches.length > 1) {
      throw new ValidationError(
        `messaging bots ${ref} matches more than one bot: use a bot's id`,
      );
    }
    ids.push(matches[0]?.id as string);
  }
  return [...new Set(ids)];
}

function resolveMessaging(tx: Tx | Db, scope: KeyScopeInput) {
  const raw = scope.messaging;
  if (raw === undefined) return undefined;
  const mode = (raw.mode ?? "send") as MessagingMode;
  if (!(messagingModes as readonly string[]).includes(mode)) {
    throw new ValidationError(
      `unknown messaging mode "${raw.mode}": a key's messaging mode is ${andList(messagingModes)}`,
    );
  }
  const peers = (raw.peers ?? "all") as MessagingPeerScope;
  if (!(messagingPeerScopes as readonly string[]).includes(peers)) {
    throw new ValidationError(
      `unknown messaging peers "${raw.peers}": messaging peers is ${andList(messagingPeerScopes)}`,
    );
  }
  return { mode, peers, botIds: botIdsOf(tx as Tx, raw.bots) };
}

function resolveScopeInput(
  tx: Tx | Db,
  scope: KeyScopeInput,
  listExisting = true,
) {
  const messaging = resolveMessaging(tx, scope);
  if (scope.inboxOnly) {
    if (
      (scope.products?.length ?? 0) > 0 ||
      (scope.projects?.length ?? 0) > 0 ||
      (scope.actions?.length ?? 0) > 0
    ) {
      throw new ValidationError(
        "an inbox-only key takes no products, projects or actions: leave them out or pass them empty",
      );
    }
    return {
      inboxOnly: true,
      actions: null as ApiKeyAction[] | null,
      productIds: null as string[] | null,
      projectIds: null as string[] | null,
      messaging,
    };
  }
  return {
    inboxOnly: false,
    actions: validActions(scope.actions),
    productIds: productIdsOf(tx as Tx, scope.products, listExisting),
    projectIds: projectIdsOf(tx as Tx, scope.projects, listExisting),
    messaging,
  };
}

/** The ids of the bots these messaging refs name, by id, label or name ignoring the case of A-Z. */
export function messagingBotIds(
  tx: Tx | Db,
  refs: string[] | undefined,
): string[] {
  return botIdsOf(tx as Tx, refs);
}

/**
 * Validates `scope` against current products, projects and actions without
 * writing. Pass `listExisting: false` when the caller holds no key, so a
 * refused product or project never answers with the ones that exist.
 */
export function validateKeyScope(
  db: Db | Tx,
  scope: KeyScopeInput,
  options: { listExisting?: boolean } = {},
): void {
  resolveScopeInput(db, scope, options.listExisting ?? true);
}

function writeScopeGrants(
  tx: Tx,
  keyId: string,
  productIds: string[] | null,
  projectIds: string[] | null,
  messagingBotIds?: string[],
) {
  if (productIds?.length) {
    tx.insert(apiKeyProduct)
      .values(productIds.map((productId) => ({ apiKeyId: keyId, productId })))
      .run();
  }
  if (projectIds?.length) {
    tx.insert(apiKeyProject)
      .values(projectIds.map((projectId) => ({ apiKeyId: keyId, projectId })))
      .run();
  }
  if (messagingBotIds?.length) {
    tx.insert(apiKeyMessagePeer)
      .values(messagingBotIds.map((botId) => ({ apiKeyId: keyId, botId })))
      .run();
  }
}

function mintKey(tx: Tx, actorId: string, scope: KeyScopeInput): string {
  return insertKey(tx, actorId, resolveScopeInput(tx, scope));
}

function insertKey(
  tx: Tx,
  actorId: string,
  {
    inboxOnly,
    actions,
    productIds,
    projectIds,
    messaging,
  }: ReturnType<typeof resolveScopeInput>,
  inviteId: string | null = null,
): string {
  const prefix = randomBytes(4).toString("hex");
  const key = `trail_${prefix}_${randomBytes(32).toString("base64url")}`;
  const { id } = tx
    .insert(apiKey)
    .values({
      actorId,
      prefix,
      hash: sha256(key).toString("hex"),
      inboxOnly,
      actions,
      messagingMode: messaging?.mode ?? "send",
      messagingPeers: messaging?.peers ?? "all",
      inviteId,
    })
    .returning({ id: apiKey.id })
    .get();
  writeScopeGrants(tx, id, productIds, projectIds, messaging?.botIds);
  return key;
}

function botLabelled(tx: Tx, label: string): Actor | undefined {
  return tx
    .select()
    .from(actor)
    .where(and(eq(actor.kind, "bot"), eq(actor.label, label)))
    .get();
}

const labelTaken = (holder: Actor) =>
  `label "${holder.label}" is already on bot "${holder.displayName}" (${holder.id}): one label names one bot`;

/** Transactional core of `createBot` for callers already inside an immediate write transaction. */
export function createBotTx(
  tx: Tx,
  displayName: string,
  options: { label?: string; title?: string; scope?: KeyScopeInput } = {},
): { actor: Actor; key: string } {
  const name = displayNameOf(displayName);
  const label = options.label === undefined ? null : labelOf(options.label);
  const title =
    options.title === undefined ? null : validBotTitle(options.title);
  const twin = tx
    .select()
    .from(actor)
    .where(
      and(
        eq(actor.kind, "bot"),
        sql`lower(${actor.displayName}) = lower(${name})`,
      ),
    )
    .get();
  if (twin) {
    throw new ConflictError(
      `a bot named "${twin.displayName}" already exists (${twin.id}), and bot names match ignoring the case of A-Z: pick another name than "${name}", or mint that bot another key with \`trail key create ${twin.label ?? twin.id}\``,
    );
  }
  const holder = label === null ? undefined : botLabelled(tx, label);
  if (holder) {
    throw new ConflictError(
      `${labelTaken(holder)}, so mint that bot another key with \`trail key create ${label}\``,
    );
  }
  const created = tx
    .insert(actor)
    .values({ kind: "bot", displayName: name, label, title })
    .returning()
    .get();
  return {
    actor: created,
    key: mintKey(tx, created.id, options.scope ?? {}),
  };
}

/**
 * Creates a bot and its key, scoped to `options.scope`. The key is returned
 * once and never stored. A bot's name (ignoring the case of A-Z), and its
 * label when it has one, are unique among bots.
 */
export function createBot(
  db: Db,
  displayName: string,
  options: { label?: string; title?: string; scope?: KeyScopeInput } = {},
): { actor: Actor; key: string } {
  return db.transaction((tx) => createBotTx(tx, displayName, options), {
    behavior: "immediate",
  });
}

/** The one bot whose label is `ref` or whose name is `ref` ignoring the case of A-Z; two is ambiguous. */
function onlyBotByLabelOrName(tx: Tx, ref: string): Actor | undefined {
  const matches = tx
    .select()
    .from(actor)
    .where(
      and(
        eq(actor.kind, "bot"),
        or(
          eq(actor.label, ref),
          sql`lower(${actor.displayName}) = lower(${ref})`,
        ),
      ),
    )
    .all();
  if (matches.length > 1) {
    throw new ConflictError(
      `"${ref}" matches more than one bot (${matches.map((m) => m.id).join(", ")}): use a bot's id`,
    );
  }
  return matches[0];
}

/**
 * The bot whose actor id, label or name (ignoring the case of A-Z) is `ref`; an
 * id wins outright, and a label or name matching two bots is ambiguous. An id
 * that is a person's is refused, `why` saying what that person can't have.
 */
export function botByRef(tx: Tx, ref: string, why: string): Actor {
  const bot =
    tx.select().from(actor).where(eq(actor.id, ref)).get() ??
    onlyBotByLabelOrName(tx, ref);
  if (!bot) {
    throw new NotFoundError(
      `no bot with id, label or name ${ref}: \`trail key list\` shows each bot's id, name and label`,
    );
  }
  if (bot.kind !== "bot") {
    throw new ConflictError(`${bot.id} is a person, not a bot: ${why}`);
  }
  return bot;
}

/**
 * Sets a bot's display name. `botRef` is its actor id, label or current name
 * (names match ignoring the case of A-Z); an id wins outright, and a label or
 * name matching two bots is ambiguous and refused. A bot may take its own name
 * in another case. People are refused: their names come from their sign-in.
 */
export function renameBot(
  db: Db,
  botRef: string,
  newName: string,
): { id: string; oldName: string; newName: string } {
  const name = displayNameOf(newName);
  return db.transaction(
    (tx) => {
      const bot = botByRef(
        tx,
        botRef,
        "people's names come from their sign-in",
      );
      const twin = tx
        .select()
        .from(actor)
        .where(
          and(
            eq(actor.kind, "bot"),
            sql`lower(${actor.displayName}) = lower(${name})`,
          ),
        )
        .get();
      if (twin && twin.id !== bot.id) {
        throw new ConflictError(
          `a bot named "${twin.displayName}" already exists (${twin.id}), and bot names match ignoring the case of A-Z: pick another name than "${name}"`,
        );
      }
      tx.update(actor)
        .set({ displayName: name })
        .where(eq(actor.id, bot.id))
        .run();
      return { id: bot.id, oldName: bot.displayName, newName: name };
    },
    { behavior: "immediate" },
  );
}

/**
 * Sets a bot's title, trimmed, or clears it with null; `botRef` finds the bot
 * as `renameBot`'s does. People are refused: only bots have titles.
 */
export function setBotTitle(
  db: Db,
  botRef: string,
  newTitle: string | null,
): { id: string; oldTitle: string | null; newTitle: string | null } {
  const title = newTitle === null ? null : validBotTitle(newTitle);
  return db.transaction(
    (tx) => {
      const bot = botByRef(tx, botRef, "only bots have titles");
      tx.update(actor).set({ title }).where(eq(actor.id, bot.id)).run();
      return { id: bot.id, oldTitle: bot.title, newTitle: title };
    },
    { behavior: "immediate" },
  );
}

/**
 * Sets a bot's photo as `setActorPhoto` does, or clears it with null; `botRef`
 * finds the bot as `renameBot`'s does. People are refused: signing in with
 * GitHub sets theirs.
 */
export function setBotPhoto(
  db: Db,
  botRef: string,
  bytes: Uint8Array | null,
): {
  id: string;
  name: string;
  oldPhotoUrl: string | null;
  newPhotoUrl: string | null;
} {
  return db.transaction(
    (tx) => {
      const bot = botByRef(
        tx,
        botRef,
        "people's photos come from their GitHub sign-in",
      );
      const oldPhotoUrl = photoUrlOf(tx, bot.id);
      if (bytes === null) clearActorPhoto(tx, bot.id);
      else setActorPhoto(tx, bot.id, bytes);
      return {
        id: bot.id,
        name: bot.displayName,
        oldPhotoUrl,
        newPhotoUrl: photoUrlOf(tx, bot.id),
      };
    },
    { behavior: "immediate" },
  );
}

/**
 * Sets a bot's label, trimmed, or clears it with null; `botRef` finds the bot
 * as `renameBot`'s does. Labels are unique among bots, as in `createBot`, and
 * people are refused: only bots have labels.
 */
export function setBotLabel(
  db: Db,
  botRef: string,
  newLabel: string | null,
): {
  id: string;
  name: string;
  oldLabel: string | null;
  newLabel: string | null;
} {
  const label = newLabel === null ? null : labelOf(newLabel);
  return db.transaction(
    (tx) => {
      const bot = botByRef(tx, botRef, "only bots have labels");
      const holder = label === null ? undefined : botLabelled(tx, label);
      if (holder && holder.id !== bot.id) {
        throw new ConflictError(labelTaken(holder));
      }
      tx.update(actor).set({ label }).where(eq(actor.id, bot.id)).run();
      return {
        id: bot.id,
        name: bot.displayName,
        oldLabel: bot.label,
        newLabel: label,
      };
    },
    { behavior: "immediate" },
  );
}

/** A bot's handler as the operator and the bot itself see it. */
export type HandlerView = { id: string; name: string; email: string };

/** The handler with this actor id, null for none. */
export const handlerOf = (
  tx: Tx | Db,
  id: string | null,
): HandlerView | null => {
  if (id === null) return null;
  const row = tx
    .select({
      id: actor.id,
      name: actor.displayName,
      email: sql<string>`coalesce(${actor.email}, ${actor.githubEmail})`,
    })
    .from(actor)
    .where(eq(actor.id, id))
    .get();
  // a handler always has an address: setBotHandler finds it by one
  return row ?? null;
};

/**
 * The member whose address is `email`, in any case: a person let in by an email
 * invite, or one who signed in with GitHub and has a verified primary address
 * on file.
 */
function memberByEmail(tx: Tx, email: string): HandlerView {
  const address = email.trim().toLowerCase();
  const found = tx
    .select({ id: actor.id, name: actor.displayName, email: actor.email })
    .from(actor)
    .innerJoin(invite, eq(invite.email, actor.email))
    .where(and(eq(actor.email, address), eq(actor.kind, "human")))
    .get();
  if (found) return { ...found, email: address };
  const github = tx
    .select({
      id: actor.id,
      name: actor.displayName,
      login: actor.githubLogin,
      isOwner: actor.isOwner,
      inviteId: invite.id,
    })
    .from(actor)
    .leftJoin(invite, eq(invite.githubId, actor.githubId))
    .where(and(eq(actor.githubEmail, address), eq(actor.kind, "human")))
    .get();
  if (github && (github.isOwner || github.inviteId !== null)) {
    return { id: github.id, name: github.name, email: address };
  }
  if (github) {
    const username = github.login
      ? `@${github.login}`
      : "their GitHub username";
    throw new NotFoundError(
      `${address} is on file for ${github.name}, who signed in with GitHub but isn't a member now: if they aren't invited yet, invite ${username} on trail's People page; set the handler once they have signed in after the invite`,
    );
  }
  const invited = tx
    .select({ id: invite.id })
    .from(invite)
    .where(eq(invite.email, address))
    .get();
  if (invited) {
    throw new NotFoundError(
      `${address} is invited but hasn't signed in to trail yet: set the handler after their first sign-in`,
    );
  }
  throw new NotFoundError(
    `no trail member has the email ${address} on file. Someone who signs in with GitHub has an address on file once a sign-in reads their verified primary GitHub email; trail stores it only if they have none yet, it isn't a GitHub noreply address, and no other person or email invite has it. If all of that holds for ${address}, have them sign in to trail again, then set the handler; otherwise this address can't name them. For someone without GitHub, invite that address on trail's People page, then set the handler once they have signed in with it`,
  );
}

/**
 * Sets the person a bot works for, a member found by email, or clears it with
 * null; `botRef` finds the bot as `renameBot`'s does. `from` is the handler it
 * had, so clearing a bot with none is `{from: null, to: null}`.
 */
export function setBotHandler(
  db: Db,
  botRef: string,
  email: string | null,
): {
  id: string;
  name: string;
  from: HandlerView | null;
  to: HandlerView | null;
} {
  return db.transaction(
    (tx) => {
      const bot = botByRef(tx, botRef, "only bots have handlers");
      const to = email === null ? null : memberByEmail(tx, email);
      tx.update(actor)
        .set({ handlerId: to?.id ?? null })
        .where(eq(actor.id, bot.id))
        .run();
      return {
        id: bot.id,
        name: bot.displayName,
        from: handlerOf(tx, bot.handlerId),
        to,
      };
    },
    { behavior: "immediate" },
  );
}

/**
 * Clears the handler of every bot whose handler `removed` let in: the GitHub
 * account that claimed it, or the person of its address. The owner keeps
 * access without an invite, so stays a handler. Call with the invite's
 * removal; inviting the person again restores nothing.
 */
export function clearHandlersOfInvite(
  tx: Tx,
  removed: { githubId: number | null; email: string | null },
): void {
  const person =
    removed.githubId !== null
      ? eq(actor.githubId, removed.githubId)
      : removed.email !== null
        ? eq(actor.email, removed.email)
        : undefined;
  if (!person) return;
  tx.update(actor)
    .set({ handlerId: null })
    .where(
      inArray(
        actor.handlerId,
        tx
          .select({ id: actor.id })
          .from(actor)
          .where(
            and(person, eq(actor.kind, "human"), eq(actor.isOwner, false)),
          ),
      ),
    )
    .run();
}

/** Transactional core of `createKey` for callers already inside an immediate write transaction. */
export function createKeyTx(
  tx: Tx,
  botRef: string,
  scope: KeyScopeInput = {},
): { actor: Actor; key: string } {
  const bot = tx
    .select()
    .from(actor)
    .where(
      and(
        eq(actor.kind, "bot"),
        or(eq(actor.id, botRef), eq(actor.label, botRef)),
      ),
    )
    .get();
  if (!bot) {
    throw new NotFoundError(
      `no bot with id or label ${botRef}: \`trail key list\` shows each bot's id and label`,
    );
  }
  return { actor: bot, key: mintKey(tx, bot.id, scope) };
}

/** Mints another key, scoped to `scope`, for the bot with this actor id or label. */
export function createKey(
  db: Db,
  botRef: string,
  scope: KeyScopeInput = {},
): { actor: Actor; key: string } {
  return db.transaction((tx) => createKeyTx(tx, botRef, scope), {
    behavior: "immediate",
  });
}

/**
 * Mints another key for the bot of the live key with this prefix, with that
 * key's scope and server invite. The old key stays live.
 */
export function replaceKey(
  db: Db,
  prefix: string,
): { actor: { id: string }; key: string } {
  return db.transaction(
    (tx) => {
      const old = tx
        .select()
        .from(apiKey)
        .where(eq(apiKey.prefix, prefix))
        .get();
      if (!old) {
        throw new NotFoundError(
          `no key with prefix ${prefix}: \`trail key list\` shows each key's prefix`,
        );
      }
      if (old.revokedAt) {
        throw new ConflictError(
          `trail_${prefix} is revoked, and only a live key can be replaced`,
        );
      }
      const joined =
        old.inviteId === null
          ? undefined
          : tx
              .select()
              .from(serverInvite)
              .where(eq(serverInvite.id, old.inviteId))
              .get();
      if (joined?.revokedAt) {
        throw new ConflictError(
          `invite "${joined.name}" (${joined.id}) is revoked, so trail_${prefix} can't be replaced through it`,
        );
      }
      const scope = scopesOf(tx, [old.id]).get(old.id);
      const key = insertKey(
        tx,
        old.actorId,
        {
          inboxOnly: old.inboxOnly,
          actions: old.actions,
          productIds: scope?.products?.map((p) => p.id) ?? null,
          projectIds: scope?.projects.map((p) => p.id) ?? null,
          messaging: {
            mode: old.messagingMode,
            peers: old.messagingPeers,
            botIds: scope?.messaging?.bots.map((b) => b.id) ?? [],
          },
        },
        old.inviteId,
      );
      return { actor: { id: old.actorId }, key };
    },
    { behavior: "immediate" },
  );
}

export type KeyListing = {
  prefix: string;
  actorId: string;
  displayName: string;
  label: string | null;
  createdAt: Date;
  revokedAt: Date | null;
  scope: KeyScopeView;
};

/** The products and projects of these keys' scopes, by key id; an unrestricted key has products null. */
export function scopesOf(
  tx: Tx | Db,
  keyIds: string[],
): Map<
  string,
  Pick<KeyScope, "products" | "projects" | "inboxOnly" | "messaging">
> {
  const keyRows =
    keyIds.length === 0
      ? []
      : tx
          .select({
            id: apiKey.id,
            inboxOnly: apiKey.inboxOnly,
            messagingMode: apiKey.messagingMode,
            messagingPeers: apiKey.messagingPeers,
          })
          .from(apiKey)
          .where(inArray(apiKey.id, keyIds))
          .all();
  const inboxOnlyIds = new Set(
    keyRows.filter((k) => k.inboxOnly).map((k) => k.id),
  );
  const peers =
    keyIds.length === 0
      ? []
      : tx
          .select({
            keyId: apiKeyMessagePeer.apiKeyId,
            id: actor.id,
            name: actor.displayName,
          })
          .from(apiKeyMessagePeer)
          .innerJoin(actor, eq(actor.id, apiKeyMessagePeer.botId))
          .where(inArray(apiKeyMessagePeer.apiKeyId, keyIds))
          .orderBy(asc(actor.displayName))
          .all();
  const messagingOf = (keyId: string): KeyMessaging => {
    const row = keyRows.find((k) => k.id === keyId);
    return {
      mode: row?.messagingMode ?? "send",
      peers: row?.messagingPeers ?? "all",
      bots: peers
        .filter((p) => p.keyId === keyId)
        .map(({ id, name }) => ({ id, name })),
    };
  };
  const products =
    keyIds.length === 0
      ? []
      : tx
          .select({
            keyId: apiKeyProduct.apiKeyId,
            id: product.id,
            key: product.key,
          })
          .from(apiKeyProduct)
          .innerJoin(product, eq(product.id, apiKeyProduct.productId))
          .where(inArray(apiKeyProduct.apiKeyId, keyIds))
          .orderBy(asc(product.key))
          .all();
  const projects =
    keyIds.length === 0
      ? []
      : tx
          .select({
            keyId: apiKeyProject.apiKeyId,
            id: project.id,
            slug: project.slug,
          })
          .from(apiKeyProject)
          .innerJoin(project, eq(project.id, apiKeyProject.projectId))
          .where(inArray(apiKeyProject.apiKeyId, keyIds))
          .orderBy(asc(project.slug))
          .all();
  const scopes = new Map<
    string,
    Pick<KeyScope, "products" | "projects" | "inboxOnly" | "messaging">
  >();
  for (const keyId of keyIds) {
    if (inboxOnlyIds.has(keyId)) {
      scopes.set(keyId, {
        products: [],
        projects: [],
        inboxOnly: true,
        messaging: messagingOf(keyId),
      });
      continue;
    }
    const own = products.filter((p) => p.keyId === keyId);
    const groups = projects.filter((p) => p.keyId === keyId);
    scopes.set(keyId, {
      products:
        own.length === 0 && groups.length === 0
          ? null
          : own.map(({ id, key }) => ({ id, key })),
      projects: groups.map(({ id, slug }) => ({ id, slug })),
      messaging: messagingOf(keyId),
    });
  }
  return scopes;
}

/**
 * Bot ids in a scoped key's reach: owners of the products it
 * reaches and of the products its projects draw from, plus its named
 * messaging bots. Null when peers is "all".
 */
export function scopedMessagePeerIds(
  tx: Tx | Db,
  scope: KeyScope,
): Set<string> | null {
  const messaging = scope.messaging ?? defaultMessaging();
  if (messaging.peers === "all") return null;
  const owners =
    scope.products === null
      ? tx.select({ ownerId: product.ownerId }).from(product).all()
      : scope.products.length === 0
        ? []
        : tx
            .select({ ownerId: product.ownerId })
            .from(product)
            .where(
              inArray(
                product.id,
                scope.products.map((p) => p.id),
              ),
            )
            .all();
  const projectOwners =
    scope.projects.length === 0
      ? []
      : tx
          .select({ ownerId: product.ownerId })
          .from(projectProduct)
          .innerJoin(product, eq(product.id, projectProduct.productId))
          .where(
            inArray(
              projectProduct.projectId,
              scope.projects.map((p) => p.id),
            ),
          )
          .all();
  const ids = new Set<string>();
  for (const row of [...owners, ...projectOwners]) {
    if (row.ownerId) ids.add(row.ownerId);
  }
  for (const bot of messaging.bots) ids.add(bot.id);
  return ids;
}

/** The current scope of this key, or undefined for a revoked or missing key. */
export function liveKeyScope(db: Db | Tx, keyId: string): KeyScope | undefined {
  const live = db
    .select({ actions: apiKey.actions })
    .from(apiKey)
    .where(and(eq(apiKey.id, keyId), isNull(apiKey.revokedAt)))
    .get();
  if (!live) return undefined;
  const scope = scopesOf(db, [keyId]).get(keyId);
  return scope && { ...scope, actions: scope.inboxOnly ? [] : live.actions };
}

/** These keys' scopes as people read them, by key id, revoked keys included. */
export function keyScopeViews(
  db: Db | Tx,
  keys: { id: string; actions: ApiKeyAction[] | null }[],
): Map<string, KeyScopeView> {
  const scopes = scopesOf(
    db,
    keys.map((k) => k.id),
  );
  return new Map(
    keys.map((k) => [
      k.id,
      scopeView({
        ...(scopes.get(k.id) as Pick<
          KeyScope,
          "products" | "projects" | "inboxOnly" | "messaging"
        >),
        actions: k.actions,
      }),
    ]),
  );
}

/** Every key, oldest first, with its scope and without its hash. */
export function listKeys(db: Db): KeyListing[] {
  const rows = db
    .select({
      id: apiKey.id,
      actions: apiKey.actions,
      prefix: apiKey.prefix,
      actorId: apiKey.actorId,
      displayName: actor.displayName,
      label: actor.label,
      createdAt: apiKey.createdAt,
      revokedAt: apiKey.revokedAt,
    })
    .from(apiKey)
    .innerJoin(actor, eq(actor.id, apiKey.actorId))
    .orderBy(asc(apiKey.createdAt), asc(apiKey.id))
    .all();
  const scopes = scopesOf(
    db,
    rows.map((r) => r.id),
  );
  return rows.map(({ id, actions, ...listing }) => ({
    ...listing,
    scope: scopeView({
      ...(scopes.get(id) as Pick<
        KeyScope,
        "products" | "projects" | "inboxOnly" | "messaging"
      >),
      actions,
    }),
  }));
}

export function createHuman(
  db: Db,
  input: { displayName: string; githubId?: number },
): Actor {
  return db
    .insert(actor)
    .values({
      kind: "human",
      displayName: displayNameOf(input.displayName),
      githubId: input.githubId,
    })
    .returning()
    .get();
}

export type StoppedWebhook = {
  id: string;
  kind: WebhookSubscriptionKind;
  url: string;
};

export type RevokedKey = {
  prefix: string;
  actorId: string;
  /** the bot's label, null when it has none */
  label: string | null;
  revokedAt: Date;
  /** the revoked key's scope, to mint a like-for-like replacement from */
  scope: KeyScopeView;
  liveKeysLeft: boolean;
  /** true when a live key left has the read action */
  liveKeyCanRead: boolean;
  stopped: StoppedWebhook[];
};

/**
 * Revokes the key with this prefix; revoking a revoked key keeps its first
 * `revokedAt` and stops nothing. `stopped` is the bot's webhooks, oldest first,
 * that no key sends once this one is revoked: those recording it, and those
 * recording none when the bot is left with no live key or, on an activity
 * webhook, none with the read action. Its webhooks recording another key, and
 * a live key's reach, are not weighed.
 */
export function revokeKey(db: Db, prefix: string): RevokedKey {
  return db.transaction((tx) => revokeKeyTx(tx, prefix), {
    behavior: "immediate",
  });
}

/** Transactional core of `revokeKey` for callers already inside an immediate write transaction. */
export function revokeKeyTx(
  tx: Tx,
  prefix: string,
  now: Date = new Date(),
): RevokedKey {
  const key = tx.select().from(apiKey).where(eq(apiKey.prefix, prefix)).get();
  if (!key) throw new NotFoundError(`no key with prefix ${prefix}`);
  const revokedAt = key.revokedAt ?? now;
  if (!key.revokedAt) {
    tx.update(apiKey).set({ revokedAt }).where(eq(apiKey.id, key.id)).run();
  }
  const left = tx
    .select({ actions: apiKey.actions, inboxOnly: apiKey.inboxOnly })
    .from(apiKey)
    .where(and(eq(apiKey.actorId, key.actorId), isNull(apiKey.revokedAt)))
    .all();
  const bot = tx
    .select({ label: actor.label })
    .from(actor)
    .where(eq(actor.id, key.actorId))
    .get();
  return {
    prefix,
    actorId: key.actorId,
    label: bot?.label ?? null,
    revokedAt,
    scope: scopeView({
      ...(scopesOf(tx, [key.id]).get(key.id) as Pick<
        KeyScope,
        "products" | "projects" | "inboxOnly" | "messaging"
      >),
      actions: key.actions,
    }),
    liveKeysLeft: left.length > 0,
    liveKeyCanRead: left.some(canRead),
    stopped: key.revokedAt ? [] : stoppedWebhooks(tx, key, left),
  };
}

/** `revokeKey`'s `stopped`, read once `key` is revoked and `left` is the bot's live keys. */
function stoppedWebhooks(
  tx: Tx,
  key: { id: string; actorId: string },
  left: { actions: ApiKeyAction[] | null; inboxOnly?: boolean }[],
): StoppedWebhook[] {
  const unrecorded = isNull(webhookSubscription.apiKeyId);
  const unrecordedStopped =
    left.length === 0
      ? unrecorded
      : left.some(canRead)
        ? undefined
        : and(unrecorded, eq(webhookSubscription.kind, "activity"));
  return tx
    .select({
      id: webhookSubscription.id,
      kind: webhookSubscription.kind,
      url: webhookSubscription.url,
    })
    .from(webhookSubscription)
    .where(
      and(
        eq(webhookSubscription.actorId, key.actorId),
        or(eq(webhookSubscription.apiKeyId, key.id), unrecordedStopped),
      ),
    )
    .orderBy(asc(webhookSubscription.createdAt), asc(webhookSubscription.id))
    .all();
}

/** Product keys and project slugs to add to a key's scope and to take off it. */
export type KeyScopeEdit = {
  addProducts?: string[];
  removeProducts?: string[];
  addProjects?: string[];
  removeProjects?: string[];
};

/**
 * Adds and removes products and projects on the live key with this prefix, in
 * one transaction, and returns its scope. Adding what the key has, or removing
 * what it hasn't, changes nothing. Refused: adding to an unrestricted key, and
 * an edit leaving a restricted key with neither, which would make it unrestricted.
 */
export function editKeyScope(
  db: Db,
  prefix: string,
  edit: KeyScopeEdit,
): KeyScopeView {
  return db.transaction(
    (tx) => {
      const key = tx
        .select({
          id: apiKey.id,
          inboxOnly: apiKey.inboxOnly,
          actions: apiKey.actions,
        })
        .from(apiKey)
        .where(and(eq(apiKey.prefix, prefix), isNull(apiKey.revokedAt)))
        .get();
      if (!key) {
        throw new NotFoundError(
          `no live key with prefix ${prefix}: \`trail key list\` shows each key's prefix`,
        );
      }
      if (key.inboxOnly) {
        throw new ValidationError(
          "this key is inbox-only and reaches no products or projects: replace its scope instead of adding or removing product/project grants",
        );
      }
      const current = scopesOf(tx, [key.id]).get(key.id) as Pick<
        KeyScope,
        "products" | "projects" | "messaging"
      >;
      const adds =
        (edit.addProducts?.length ?? 0) + (edit.addProjects?.length ?? 0) > 0;
      if (current.products === null && adds) {
        throw new ValidationError(
          "this key is unrestricted and already reaches every product and project, so adding to it changes nothing: mint a key limited to what it should reach with `trail key create`, and revoke this one",
        );
      }
      const addProducts = edit.addProducts?.length
        ? (productIdsOf(tx, edit.addProducts) as string[])
        : [];
      const addProjects = edit.addProjects?.length
        ? (projectIdsOf(tx, edit.addProjects) as string[])
        : [];
      const removed = new Set(
        productIdsByKey(tx, edit.removeProducts ?? []).values(),
      );
      const slugs = (edit.removeProjects ?? []).map((s) => s.trim());
      const products = new Set(
        (current.products ?? [])
          .filter((p) => !removed.has(p.id))
          .map((p) => p.id),
      );
      const projects = new Set(
        current.projects
          .filter((p) => !slugs.includes(p.slug))
          .map((p) => p.id),
      );
      for (const id of addProducts) products.add(id);
      for (const id of addProjects) projects.add(id);
      if (current.products === null) {
        return scopeView({ ...current, actions: key.actions });
      }
      if (products.size === 0 && projects.size === 0) {
        throw new ValidationError(
          `that edit leaves the key with no product and no project, and a key with neither reaches everything: add a product or project in the same edit, or revoke the key with \`trail key revoke ${prefix}\``,
        );
      }
      tx.delete(apiKeyProduct).where(eq(apiKeyProduct.apiKeyId, key.id)).run();
      tx.delete(apiKeyProject).where(eq(apiKeyProject.apiKeyId, key.id)).run();
      if (products.size > 0) {
        tx.insert(apiKeyProduct)
          .values(
            [...products].map((productId) => ({ apiKeyId: key.id, productId })),
          )
          .run();
      }
      if (projects.size > 0) {
        tx.insert(apiKeyProject)
          .values(
            [...projects].map((projectId) => ({ apiKeyId: key.id, projectId })),
          )
          .run();
      }
      return scopeView({
        ...(scopesOf(tx, [key.id]).get(key.id) as Pick<
          KeyScope,
          "products" | "projects" | "inboxOnly" | "messaging"
        >),
        actions: key.actions,
      });
    },
    { behavior: "immediate" },
  );
}

/**
 * Replaces a live key's scope inside an existing immediate transaction without
 * rotating the secret or touching its webhook subscriptions.
 */
export function replaceKeyScopeTx(
  tx: Tx,
  keyId: string,
  scope: KeyScopeInput,
): KeyScopeView {
  const row = tx
    .select({ id: apiKey.id, revokedAt: apiKey.revokedAt })
    .from(apiKey)
    .where(eq(apiKey.id, keyId))
    .get();
  if (!row) throw new NotFoundError(`no key ${keyId}`);
  if (row.revokedAt) {
    throw new ConflictError(
      "this API key has been revoked and its scope can no longer be changed",
    );
  }
  const { inboxOnly, actions, productIds, projectIds, messaging } =
    resolveScopeInput(tx, scope);
  tx.update(apiKey)
    .set({
      inboxOnly,
      actions,
      // messaging left out keeps the key's mode, peers and allowlist
      ...(messaging
        ? { messagingMode: messaging.mode, messagingPeers: messaging.peers }
        : {}),
    })
    .where(eq(apiKey.id, keyId))
    .run();
  tx.delete(apiKeyProduct).where(eq(apiKeyProduct.apiKeyId, keyId)).run();
  tx.delete(apiKeyProject).where(eq(apiKeyProject.apiKeyId, keyId)).run();
  if (messaging) {
    tx.delete(apiKeyMessagePeer)
      .where(eq(apiKeyMessagePeer.apiKeyId, keyId))
      .run();
  }
  writeScopeGrants(tx, keyId, productIds, projectIds, messaging?.botIds);
  return scopeView({
    ...(scopesOf(tx, [keyId]).get(keyId) as Pick<
      KeyScope,
      "products" | "projects" | "inboxOnly" | "messaging"
    >),
    actions,
  });
}

/** Atomically replaces a live key's scope without rotating the key or altering webhooks. */
export function replaceKeyScope(
  db: Db,
  keyId: string,
  scope: KeyScopeInput,
): KeyScopeView {
  return db.transaction((tx) => replaceKeyScopeTx(tx, keyId, scope), {
    behavior: "immediate",
  });
}

function verifiedKey(db: Db, token: string) {
  const prefix = keyPattern.exec(token)?.[1];
  if (prefix === undefined) return null;
  const row = db
    .select({
      actor,
      id: apiKey.id,
      inboxOnly: apiKey.inboxOnly,
      actions: apiKey.actions,
      hash: apiKey.hash,
      revokedAt: apiKey.revokedAt,
    })
    .from(apiKey)
    .innerJoin(actor, eq(actor.id, apiKey.actorId))
    .where(eq(apiKey.prefix, prefix))
    .get();
  if (!row || row.revokedAt) return null;
  return timingSafeEqual(sha256(token), Buffer.from(row.hash, "hex"))
    ? row
    : null;
}

/** The bot a bearer token belongs to, or null when it is malformed, unknown or revoked. */
export function resolveKey(db: Db, token: string): Actor | null {
  return verifiedKey(db, token)?.actor ?? null;
}

/** `resolveKey` with the scope of the key the token is. */
export function authenticateKey(db: Db, token: string): KeyActor | null {
  const row = verifiedKey(db, token);
  if (!row) return null;
  const scoped = scopesOf(db, [row.id]).get(row.id) as Pick<
    KeyScope,
    "products" | "projects" | "inboxOnly" | "messaging"
  >;
  return {
    ...row.actor,
    keyId: row.id,
    scope: row.inboxOnly
      ? { ...scoped, actions: [] }
      : { ...scoped, actions: row.actions },
  };
}
