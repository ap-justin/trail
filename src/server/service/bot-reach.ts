import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type {
  WebBotLevel,
  WebBotPageView,
  WebBotRowView,
} from "../../shared/schemas.js";
import type { Db } from "../db/client.js";
import {
  type ApiKeyAction,
  actor,
  apiKey,
  apiKeyActions,
  messagingModes,
  product,
  project,
  webhookSubscription,
} from "../db/schema.js";
import {
  defaultMessaging,
  type KeyScope,
  scopedMessagePeerIds,
  scopesOf,
} from "./keys.js";
import { projectsPerProduct } from "./visible.js";
import { deliveryKey } from "./webhooks.js";

/** Where a bot's live keys reach together. */
type BotReach = Omit<WebBotRowView, "bot" | "lastActiveAt" | "worksWith">;

/** A to Z, ignoring case and accents. */
export const compareNames = new Intl.Collator("en", { sensitivity: "base" })
  .compare;

/** The scopes of each bot's live keys, by bot id; a bot with no live key is left out. With `botId`, that bot's alone. */
export function liveScopes(db: Db, botId?: string): Map<string, KeyScope[]> {
  const keys = db
    .select({
      id: apiKey.id,
      actorId: apiKey.actorId,
      actions: apiKey.actions,
    })
    .from(apiKey)
    .where(
      and(
        isNull(apiKey.revokedAt),
        botId === undefined ? undefined : eq(apiKey.actorId, botId),
      ),
    )
    .all();
  const scopes = scopesOf(
    db,
    keys.map((k) => k.id),
  );
  const byBot = new Map<string, KeyScope[]>();
  for (const { id, actorId, actions } of keys) {
    const scope = scopes.get(id);
    if (!scope) continue;
    const own = byBot.get(actorId) ?? [];
    own.push({ ...scope, actions });
    byBot.set(actorId, own);
  }
  return byBot;
}

/** The widest any one key has: scoped keys never add up to all. */
function levelOf(scopes: KeyScope[]): WebBotLevel {
  if (scopes.some((s) => !s.inboxOnly && !s.products && !s.actions))
    return "all";
  if (scopes.some((s) => !s.inboxOnly)) return "scoped";
  return scopes.length > 0 ? "inbox" : "none";
}

/** What each of these bots' live keys reach together, by bot id, from `liveScopes`. */
export function reachesOf(db: Db, scopesByBot: Map<string, KeyScope[]>) {
  const products = db
    .select({
      id: product.id,
      key: product.key,
      name: product.name,
      kind: product.kind,
      ownerId: product.ownerId,
    })
    .from(product)
    .orderBy(asc(product.key))
    .all();
  const projects = db
    .select({ id: project.id, slug: project.slug, name: project.name })
    .from(project)
    .all()
    .sort((a, b) => compareNames(a.name, b.name));
  const drawingFrom = projectsPerProduct(db);
  const named = (ids: Set<string>) =>
    projects
      .filter((p) => ids.has(p.id))
      .map(({ slug, name }) => ({ slug, name }));

  return (botId: string): BotReach => {
    const scopes = scopesByBot.get(botId) ?? [];
    // a key with no product list has no project list either, so it reaches both whole
    const everything = scopes.some((s) => s.products === null);
    const listed = new Set(
      scopes.flatMap((s) => s.products?.map((p) => p.id) ?? []),
    );
    const onKeys = new Set(
      everything ? [] : scopes.flatMap((s) => s.projects.map((p) => p.id)),
    );
    const throughProducts = new Set(
      everything
        ? []
        : [...listed]
            .flatMap((id) => drawingFrom.get(id) ?? [])
            .filter((id) => !onKeys.has(id)),
    );
    const shown = products
      .filter((p) => (everything ? p.ownerId === botId : listed.has(p.id)))
      .map(({ key, name, kind, ownerId }) => ({
        key,
        name,
        kind,
        owned: ownerId === botId,
      }));
    return {
      level: levelOf(scopes),
      allProducts: everything,
      products: [
        ...shown.filter((p) => p.owned),
        ...shown.filter((p) => !p.owned),
      ],
      allProjects: everything,
      projects: named(onKeys),
      productProjects: named(throughProducts),
    };
  };
}

/** Every action one of these keys allows, in `apiKeyActions` order; an inbox-only key allows none. */
export const allowedActions = (scopes: KeyScope[]): ApiKeyAction[] =>
  apiKeyActions.filter((action) =>
    scopes.some((s) => !s.inboxOnly && (s.actions?.includes(action) ?? true)),
  );

/** The widest mode one of the bot's live keys has, and the widest reach among its keys with that mode, by name A to Z; off with no key. */
export function messagingOf(
  db: Db,
  botId: string,
  scopes: KeyScope[],
): WebBotPageView["messaging"] {
  const modeOf = (s: KeyScope) => (s.messaging ?? defaultMessaging()).mode;
  // `messagingModes` runs from narrowest to widest
  const mode = messagingModes.findLast((m) =>
    scopes.some((s) => modeOf(s) === m),
  );
  if (mode === undefined || mode === "off")
    return { mode: "off", allBots: false, bots: [] };
  const peers = new Set<string>();
  for (const scope of scopes) {
    if (modeOf(scope) !== mode) continue;
    const reached = scopedMessagePeerIds(db, scope);
    if (reached === null) return { mode, allBots: true, bots: [] };
    for (const id of reached) peers.add(id);
  }
  peers.delete(botId);
  const bots = db
    .select({ name: actor.displayName })
    .from(actor)
    .where(and(eq(actor.kind, "bot"), inArray(actor.id, [...peers])))
    .all()
    .map((b) => b.name)
    .sort(compareNames);
  return { mode, allBots: false, bots };
}

/**
 * A new message wakes the bot: it, or the doorbell it named, has a message
 * stream open (`listening`) or an unpaused inbox webhook with a key to send on.
 */
export function wakesOnMessage(
  db: Db,
  botId: string,
  listening: (botId: string) => boolean,
): boolean {
  const bot = db
    .select({ id: actor.id, doorbellId: actor.doorbellId })
    .from(actor)
    .where(eq(actor.id, botId))
    .get();
  return !!bot && wakingBots(db, [bot], listening).has(botId);
}

export function wakingBots(
  db: Db,
  bots: Pick<typeof actor.$inferSelect, "id" | "doorbellId">[],
  listening: (botId: string) => boolean,
): Set<string> {
  const hearers = ({ id, doorbellId }: (typeof bots)[number]) =>
    doorbellId ? [id, doorbellId] : [id];
  const awake = new Set<string>();
  const pending = new Set<string>();
  for (const bot of bots) {
    const ids = hearers(bot);
    if (ids.some(listening)) {
      awake.add(bot.id);
      continue;
    }
    for (const id of ids) pending.add(id);
  }
  if (pending.size === 0) return awake;
  const hooks = db
    .select()
    .from(webhookSubscription)
    .where(
      and(
        inArray(webhookSubscription.actorId, [...pending]),
        eq(webhookSubscription.kind, "inbox"),
        isNull(webhookSubscription.pausedAt),
      ),
    )
    .all();
  const active = new Set<string>();
  for (const sub of hooks) {
    if (!active.has(sub.actorId) && "keyId" in deliveryKey(db, sub, null))
      active.add(sub.actorId);
  }
  for (const bot of bots) {
    if (hearers(bot).some((id) => active.has(id))) awake.add(bot.id);
  }
  return awake;
}
