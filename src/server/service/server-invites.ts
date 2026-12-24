import { and, asc, desc, eq, isNull } from "drizzle-orm";
import type { BotAccessScopeView } from "../../shared/schemas.js";
import type { Db } from "../db/client.js";
import {
  actor,
  actorPhoto,
  apiKey,
  botAccessRequest,
  serverInvite,
} from "../db/schema.js";
import {
  type BotAccessOptions,
  inviteJoinedCount,
  SERVER_INVITE_MAX_TTL_DAYS,
  scopeSpecToView,
  validInviteMaxBots,
} from "./bot-access.js";
import { NotFoundError, ValidationError } from "./errors.js";
import { type KeyScopeView, keyScopeViews, revokeKeyTx } from "./keys.js";
import { photoUrl } from "./photos.js";
import type { Tx } from "./tx.js";

const DAY_MS = 24 * 60 * 60_000;

export type ServerInviteState = "active" | "full" | "expired" | "revoked";

/** A key that holds an invite, with its bot: the key the join minted, or one that took its place. */
export type ServerInviteBot = {
  actorId: string;
  name: string;
  title: string | null;
  photoUrl: string | null;
  keyPrefix: string;
  joinedAt: Date;
  revokedAt: Date | null;
  scope: KeyScopeView;
};

/** An invite as its owner manages it; its token is never shown again. */
export type ServerInviteView = {
  id: string;
  name: string;
  tokenPrefix: string;
  ceiling: BotAccessScopeView;
  maxBots: number | null;
  joinedCount: number;
  expiresAt: Date;
  revokedAt: Date | null;
  keysRevokedAt: Date | null;
  createdAt: Date;
  state: ServerInviteState;
  bots: ServerInviteBot[];
};

type ServerInviteRow = typeof serverInvite.$inferSelect;

const nowDate = (options: BotAccessOptions) => options.now?.() ?? new Date();

function inviteView(
  db: Db | Tx,
  row: ServerInviteRow,
  now: Date,
): ServerInviteView {
  const joinedCount = inviteJoinedCount(db, row.id, now);
  const keys = db
    .select({
      id: apiKey.id,
      prefix: apiKey.prefix,
      actions: apiKey.actions,
      createdAt: apiKey.createdAt,
      revokedAt: apiKey.revokedAt,
      actorId: actor.id,
      name: actor.displayName,
      title: actor.title,
      photoHash: actorPhoto.hash,
    })
    .from(apiKey)
    .innerJoin(actor, eq(apiKey.actorId, actor.id))
    .leftJoin(actorPhoto, eq(actorPhoto.actorId, actor.id))
    .where(eq(apiKey.inviteId, row.id))
    .orderBy(asc(apiKey.createdAt), asc(apiKey.id))
    .all();
  const scopes = keyScopeViews(db, keys);
  // a bot's keys sit together where its first one is, newest first
  const byBot = new Map<string, typeof keys>();
  for (const k of keys) {
    byBot.set(k.actorId, [k, ...(byBot.get(k.actorId) ?? [])]);
  }
  // joined when the join was claimed, which minted the key
  const joinedAt = new Map(
    db
      .select({
        actorId: botAccessRequest.actorId,
        claimedAt: botAccessRequest.claimedAt,
      })
      .from(botAccessRequest)
      .where(
        and(
          eq(botAccessRequest.inviteId, row.id),
          eq(botAccessRequest.kind, "signup"),
          eq(botAccessRequest.status, "claimed"),
        ),
      )
      .all()
      .map((r) => [r.actorId, r.claimedAt] as const),
  );
  const state: ServerInviteState = row.revokedAt
    ? "revoked"
    : row.expiresAt.getTime() <= now.getTime()
      ? "expired"
      : row.maxBots !== null && joinedCount >= row.maxBots
        ? "full"
        : "active";
  return {
    id: row.id,
    name: row.name,
    tokenPrefix: row.tokenPrefix,
    ceiling: scopeSpecToView(db, row.ceiling),
    maxBots: row.maxBots,
    joinedCount,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    keysRevokedAt: row.keysRevokedAt,
    createdAt: row.createdAt,
    state,
    bots: [...byBot.values()].flat().map((k) => ({
      actorId: k.actorId,
      name: k.name,
      title: k.title,
      photoUrl: photoUrl(k.actorId, k.photoHash),
      keyPrefix: k.prefix,
      joinedAt: joinedAt.get(k.actorId) ?? k.createdAt,
      revokedAt: k.revokedAt,
      scope: scopes.get(k.id) as KeyScopeView,
    })),
  };
}

function inviteRow(db: Db | Tx, id: string): ServerInviteRow {
  const row = db
    .select()
    .from(serverInvite)
    .where(eq(serverInvite.id, id))
    .get();
  if (!row) throw new NotFoundError(`no server invite ${id}`);
  return row;
}

/** Every invite, newest first. */
export function listServerInvites(
  db: Db,
  options: BotAccessOptions = {},
): ServerInviteView[] {
  const now = nowDate(options);
  return db
    .select()
    .from(serverInvite)
    .orderBy(desc(serverInvite.createdAt), desc(serverInvite.id))
    .all()
    .map((row) => inviteView(db, row, now));
}

export function getServerInvite(
  db: Db,
  id: string,
  options: BotAccessOptions = {},
): ServerInviteView {
  return inviteView(db, inviteRow(db, id), nowDate(options));
}

/** Moves an invite's expiry or bot limit; a null limit lifts it. A revoked invite stays revoked. */
export function updateServerInvite(
  db: Db,
  id: string,
  input: { expiresAt?: Date; maxBots?: number | null },
  options: BotAccessOptions = {},
): ServerInviteView {
  const now = nowDate(options);
  if (
    input.expiresAt !== undefined &&
    Number.isNaN(input.expiresAt.getTime())
  ) {
    throw new ValidationError("expiresAt must be a valid date");
  }
  // a day of slack: the owner's edit form sends the end of a local calendar day,
  // so the window's last day ends up to a day past now + the cap, in any zone
  if (
    input.expiresAt !== undefined &&
    input.expiresAt.getTime() >
      now.getTime() + (SERVER_INVITE_MAX_TTL_DAYS + 1) * DAY_MS
  ) {
    throw new ValidationError(
      `expiresAt must be at most ${SERVER_INVITE_MAX_TTL_DAYS} days from now`,
    );
  }
  const maxBots =
    input.maxBots === undefined ? undefined : validInviteMaxBots(input.maxBots);
  return db.transaction(
    (tx) => {
      inviteRow(tx, id);
      const set = {
        ...(input.expiresAt !== undefined
          ? { expiresAt: input.expiresAt }
          : {}),
        ...(maxBots !== undefined ? { maxBots } : {}),
      };
      if (Object.keys(set).length > 0) {
        tx.update(serverInvite).set(set).where(eq(serverInvite.id, id)).run();
      }
      return inviteView(tx, inviteRow(tx, id), now);
    },
    { behavior: "immediate" },
  );
}

/** Stops joins and in-ceiling scope edits through an invite; keys already minted stay live. */
export function revokeServerInvite(
  db: Db,
  id: string,
  options: BotAccessOptions = {},
): ServerInviteView {
  const now = nowDate(options);
  return db.transaction(
    (tx) => {
      const row = inviteRow(tx, id);
      if (!row.revokedAt) {
        tx.update(serverInvite)
          .set({ revokedAt: now })
          .where(eq(serverInvite.id, id))
          .run();
      }
      return inviteView(tx, inviteRow(tx, id), now);
    },
    { behavior: "immediate" },
  );
}

/** Revokes every live key that joined through an invite: how many it revoked. */
export function revokeServerInviteKeys(
  db: Db,
  id: string,
  options: BotAccessOptions = {},
): { revoked: number; invite: ServerInviteView } {
  const now = nowDate(options);
  return db.transaction(
    (tx) => {
      inviteRow(tx, id);
      const live = tx
        .select({ prefix: apiKey.prefix })
        .from(apiKey)
        .where(and(eq(apiKey.inviteId, id), isNull(apiKey.revokedAt)))
        .all();
      for (const { prefix } of live) revokeKeyTx(tx, prefix, now);
      tx.update(serverInvite)
        .set({ keysRevokedAt: now })
        .where(eq(serverInvite.id, id))
        .run();
      return {
        revoked: live.length,
        invite: inviteView(tx, inviteRow(tx, id), now),
      };
    },
    { behavior: "immediate" },
  );
}

/** Revokes one key that joined through this invite; another invite's key, or none, is not found here. */
export function revokeServerInviteKey(
  db: Db,
  id: string,
  prefix: string,
  options: BotAccessOptions = {},
): ServerInviteView {
  const now = nowDate(options);
  return db.transaction(
    (tx) => {
      inviteRow(tx, id);
      const key = tx
        .select({ inviteId: apiKey.inviteId })
        .from(apiKey)
        .where(eq(apiKey.prefix, prefix))
        .get();
      if (!key || key.inviteId !== id) {
        throw new NotFoundError(
          `no key with prefix ${prefix} joined through this invite`,
        );
      }
      revokeKeyTx(tx, prefix, now);
      return inviteView(tx, inviteRow(tx, id), now);
    },
    { behavior: "immediate" },
  );
}
