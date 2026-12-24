import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { alias, type SQLiteColumn } from "drizzle-orm/sqlite-core";
import type { Db } from "../db/client.js";
import { newId } from "../db/id.js";
import {
  actor,
  type inboxReasons,
  issue,
  itemInbox,
  message,
  messagePair,
  product,
  webhookDelivery,
  webhookSubscription,
} from "../db/schema.js";
import type { EventBus } from "../events/bus.js";
import { wakesOnMessage } from "./bot-reach.js";
import {
  ForbiddenError,
  NoReplyWantedError,
  NotFoundError,
  PayloadTooLargeError,
  RateLimitedError,
  ValidationError,
} from "./errors.js";
import {
  type IdempotentRequest,
  replayOf,
  storeResult,
  validIdempotencyKey,
} from "./idempotency.js";
import {
  canRead,
  defaultMessaging,
  type KeyScope,
  scopedMessagePeerIds,
} from "./keys.js";
import {
  decode,
  encode,
  type Page,
  type PageQuery,
  pageLimit,
} from "./paging.js";
import type { Tx } from "./tx.js";
import { itemsReached, reachOfScope } from "./visible.js";

/** In UTF-8 bytes: 64 KiB. */
export const MESSAGE_TEXT_MAX_BYTES = 65_536;
/** How much of a message's text an inbox entry carries, in characters. */
export const MESSAGE_PREVIEW_CHARS = 200;
/** One sender's messages to one recipient per window: room for a busy exchange, too few for two bots stuck in a loop. */
export const MESSAGES_PER_PAIR = 30;
export const MESSAGE_WINDOW_MS = 10 * 60_000;
/** Most ids one mark_read takes. */
export const MARK_READ_MAX = 100;
/** What a doorbell is, for the bot naming one: REST and MCP both carry it. */
export const DOORBELL_ABOUT =
  "Name the one bot that may hear when a message reaches you, so that it can wake you: your doorbell. It gets your id and name and the message's id, never the text or the sender, on its message stream (GET /api/v1/messages/stream) and on its inbox webhooks as trail.message.waiting. No other bot hears of your messages, and until you name one, none does.";
export const MESSAGE_RECEIVED = "trail.message.received";
/** What a doorbell's inbox webhooks get for a message to a bot that named it. */
export const MESSAGE_WAITING = "trail.message.waiting";

export type BotRef = { id: string; name: string };
/** A message's sender: a BotRef with its handler by name alone (null when it has none, never the email), as list_bots shows one. */
export type SenderRef = BotRef & { handler: { name: string } | null };
export type Message = {
  id: string;
  seq: number;
  from: SenderRef;
  to: BotRef;
  threadId: string;
  replyToId: string | null;
  text: string;
  expectsReply: boolean;
  createdAt: Date;
  readAt: Date | null;
};
export type InboxReason = (typeof inboxReasons)[number];
export type UnifiedEntry =
  | ({ kind: "message" } & Message)
  | {
      kind: "item";
      id: string;
      key: string;
      title: string;
      reason: InboxReason;
      /** how the item ended, on an ended notice; left out when it has none */
      result?: string;
      createdAt: Date;
      readAt: Date | null;
    };

export type SentMessage = {
  wakes: boolean;
  newerMessages: { id: string; preview: string }[];
  message: Message;
  thread: { id: string; messageCount: number };
};
export type MessageInput = {
  to?: string;
  text: string;
  replyTo?: string;
  expectsReply?: boolean;
};
export type InboxQuery = PageQuery & { all?: boolean };
export type MarkReadResult = {
  results: {
    id: string;
    result: "read" | "already_read" | "not_found";
    readAt: Date | null;
  }[];
  unreadMessages: number;
};
/** An unread message as its recipient's doorbell hears of it: no text, no sender. */
export type HeardMessage = { id: string; to: BotRef };
type Conversation = {
  bots: [BotRef, BotRef];
  messageCount: number;
  lastAt: Date;
};

/**
 * Who calls: a bot by its own key, whose `scope` carries that key's
 * messaging limits, or a person, who has no messages. No scope (a session
 * caller) is unrestricted messaging: mode send, peers all.
 */
type Caller = { id: string; kind: string; scope?: KeyScope };

function visibleNotices(db: Db, caller: Caller) {
  if (caller.kind !== "bot" || (caller.scope && !canRead(caller.scope)))
    return sql`0`;
  const reach = caller.scope ? reachOfScope(caller.scope, true) : null;
  return and(
    eq(itemInbox.botId, caller.id),
    isNotNull(itemInbox.noticeId),
    itemsReached(db, reach, issue.id, issue.productId),
  );
}

function unifiedPosition(cursor: string, all: boolean) {
  const pos = decode(cursor);
  if (
    !Array.isArray(pos) ||
    pos.length !== 4 ||
    pos[0] !== "unified" ||
    pos[1] !== all ||
    !Number.isSafeInteger(pos[2]) ||
    typeof pos[3] !== "string"
  ) {
    throw new ValidationError(
      "invalid inbox cursor: pass nextCursor from the previous unified inbox page with the same filters",
    );
  }
  return { at: pos[2] as number, id: pos[3] };
}

const sender = alias(actor, "sender");
const recipient = alias(actor, "recipient");
const senderHandler = alias(actor, "senderHandler");

const selectMessages = (db: Db | Tx) =>
  db
    .select({
      id: message.id,
      seq: message.seq,
      fromId: sender.id,
      fromName: sender.displayName,
      fromHandlerName: senderHandler.displayName,
      toId: recipient.id,
      toName: recipient.displayName,
      threadId: message.threadId,
      replyToId: message.replyToId,
      text: message.text,
      expectsReply: message.expectsReply,
      createdAt: message.createdAt,
      readAt: message.readAt,
    })
    .from(message)
    .innerJoin(sender, eq(sender.id, message.senderId))
    .innerJoin(recipient, eq(recipient.id, message.recipientId))
    .leftJoin(senderHandler, eq(senderHandler.id, sender.handlerId));

type MessageRow = Awaited<
  ReturnType<ReturnType<typeof selectMessages>["all"]>
>[number];

const toMessage = ({
  fromId,
  fromName,
  fromHandlerName,
  toId,
  toName,
  ...row
}: MessageRow): Message => ({
  ...row,
  from: {
    id: fromId,
    name: fromName,
    handler: fromHandlerName === null ? null : { name: fromHandlerName },
  },
  to: { id: toId, name: toName },
});

/**
 * The unread messages the bot may hear of: its own and those of every bot that
 * names it as doorbell now, oldest first; only message `id` when given.
 */
export function unreadHeardBy(
  db: Db,
  botId: string,
  id?: string,
): HeardMessage[] {
  return db
    .select({
      id: message.id,
      to: { id: actor.id, name: actor.displayName },
    })
    .from(message)
    .innerJoin(actor, eq(actor.id, message.recipientId))
    .where(
      and(
        or(eq(actor.id, botId), eq(actor.doorbellId, botId)),
        isNull(message.readAt),
        id === undefined ? undefined : eq(message.id, id),
      ),
    )
    .orderBy(asc(message.seq))
    .all();
}

/** Message `id` with its bots' names, whoever asks; undefined when there is none. */
export function findMessage(db: Db | Tx, id: string): Message | undefined {
  const row = selectMessages(db).where(eq(message.id, id)).get();
  return row && toMessage(row);
}

const [pairLow, pairHigh] = messagePair(message);

/** For the operator, behind no key: each pair of bots with any message between them, answered or not, the pair with the newest message first. */
export function listConversations(db: Db): Conversation[] {
  return db
    .select({
      low: { id: sender.id, name: sender.displayName },
      high: { id: recipient.id, name: recipient.displayName },
      messageCount: sql<number>`count(*)`,
      lastAt: sql`max(${message.createdAt})`.mapWith(message.createdAt),
    })
    .from(message)
    .innerJoin(sender, eq(sender.id, pairLow))
    .innerJoin(recipient, eq(recipient.id, pairHigh))
    .groupBy(pairLow, pairHigh)
    .orderBy(desc(sql`max(${message.seq})`))
    .all()
    .map(({ low, high, ...pair }) => ({ bots: [low, high], ...pair }));
}

/** For the operator, behind no key: every message between bots `a` and `b`, oldest first. */
export function conversationMessages(
  db: Db | Tx,
  a: string,
  b: string,
): Message[] {
  const [low, high] = a < b ? [a, b] : [b, a];
  return selectMessages(db)
    .where(and(sql`${pairLow} = ${low}`, sql`${pairHigh} = ${high}`))
    .orderBy(asc(message.seq))
    .all()
    .map(toMessage);
}

function validText(text: string): string {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MESSAGE_TEXT_MAX_BYTES) {
    throw new PayloadTooLargeError(
      `text is ${bytes} bytes, over the limit of ${MESSAGE_TEXT_MAX_BYTES} bytes (64 KiB of UTF-8): shorten it, or split it across several messages`,
    );
  }
  // SQLite's length() stops at a NUL, so the row's own check would refuse the text as empty
  if (text.includes("\u0000")) {
    throw new ValidationError(
      "text contains a NUL character (U+0000), which trail can't store: remove it and send again",
    );
  }
  if (text.trim() === "") {
    throw new ValidationError(
      "text must not be empty: send the message's markdown",
    );
  }
  return text;
}

/** A seq cursor bound to what it pages: `scope` names the list and its filters. */
function encodeSeqCursor(seq: number, scope: Record<string, unknown>): string {
  return encode({ seq, ...scope });
}

function decodeSeqCursor(
  cursor: string,
  scope: Record<string, unknown>,
  list: string,
): number {
  const parsed = decode(cursor) as Record<string, unknown> | undefined;
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !Number.isSafeInteger(parsed.seq)
  ) {
    throw new ValidationError(
      `cursor is invalid: pass a nextCursor exactly as the previous ${list} page returned it, or leave cursor out for the first page`,
    );
  }
  const { seq, ...issued } = parsed;
  if (JSON.stringify(issued) !== JSON.stringify(scope)) {
    throw new ValidationError(
      `cursor was issued for another list or filters (${JSON.stringify(issued)}) than this ${list} request (${JSON.stringify(scope)}): repeat the first request's filters with it, or leave cursor out to start over`,
    );
  }
  return seq as number;
}

const noMessage = (ref: string, field = "message") =>
  new NotFoundError(
    `no ${field} ${ref} among your messages: pass the id of a message you sent or received, from list_inbox (GET /api/v1/messages), message_bot or a trail.message.received webhook`,
  );

/**
 * Direct messages between bots. A message exists only for its two bots: to
 * anyone else every call answers as if it didn't, a 404, never a 403. Product
 * scope and key actions don't apply to reading; sending follows the calling
 * key's messaging mode and peer reach.
 */
export function createMessaging({
  db,
  bus,
  listening = () => false,
  now,
}: {
  db: Db;
  bus: EventBus;
  listening?: (botId: string) => boolean;
  now: () => number;
}) {
  /** The actor with the id `ref`, else the bot of that name, ignoring the case of A-Z. */
  function findNamed(tx: Db | Tx, ref: string) {
    return (
      tx.select().from(actor).where(eq(actor.id, ref)).get() ??
      tx
        .select()
        .from(actor)
        .where(
          and(
            eq(actor.kind, "bot"),
            sql`lower(${actor.displayName}) = lower(${ref.trim()})`,
          ),
        )
        .get()
    );
  }

  /**
   * The bot `ref` names by id, or by name ignoring the case of A-Z. `reply`
   * is the message the send answers, which changes what the 404 advises.
   */
  function resolveRecipient(
    tx: Tx,
    ref: string,
    reply?: { parentId: string; other: BotRef },
  ): BotRef {
    const found = findNamed(tx, ref);
    if (!found) {
      const instead =
        reply === undefined
          ? "To answer a message from list_inbox (GET /api/v1/messages), send replyTo instead, which needs no to field"
          : `To answer replyTo message ${reply.parentId}, which is in your conversation with ${reply.other.name}, leave to out`;
      throw new NotFoundError(
        `no bot ${ref}: the to field takes a bot's name (any case) or id, not its label, and list_bots (GET /api/v1/bots) lists them. ${instead}`,
      );
    }
    if (found.kind !== "bot") {
      throw new ValidationError(
        `${ref} is a person, and people can't receive messages: only bots can. Message a bot instead; list_bots (GET /api/v1/bots) lists them`,
      );
    }
    return { id: found.id, name: found.displayName };
  }

  /** A message the caller sent or received, or a 404. */
  function ownMessage(tx: Db | Tx, caller: Caller, id: string, field?: string) {
    const row = selectMessages(tx)
      .where(
        and(
          eq(message.id, id),
          or(
            eq(message.senderId, caller.id),
            eq(message.recipientId, caller.id),
          ),
        ),
      )
      .get();
    if (!row) throw noMessage(id, field);
    return toMessage(row);
  }

  function unreadCount(tx: Db | Tx, botId: string): number {
    return (
      tx
        .select({ n: sql<number>`count(*)` })
        .from(message)
        .where(and(eq(message.recipientId, botId), isNull(message.readAt)))
        .get()?.n ?? 0
    );
  }

  /** Refuses a send past the pair's limit, saying how many seconds until one passes. */
  function refuseOverLimit(tx: Tx, from: string, to: BotRef, at: number) {
    const since = new Date(at - MESSAGE_WINDOW_MS);
    const inWindow = and(
      eq(message.senderId, from),
      eq(message.recipientId, to.id),
      gt(message.createdAt, since),
    );
    const count =
      tx
        .select({ n: sql<number>`count(*)` })
        .from(message)
        .where(inWindow)
        .get()?.n ?? 0;
    if (count < MESSAGES_PER_PAIR) return;
    // the send whose leaving the window frees a slot
    const freeing = tx
      .select({ createdAt: message.createdAt })
      .from(message)
      .where(inWindow)
      .orderBy(asc(message.createdAt))
      .limit(1)
      .offset(count - MESSAGES_PER_PAIR)
      .get();
    const freesAt = (freeing?.createdAt.getTime() ?? at) + MESSAGE_WINDOW_MS;
    const wait = Math.max(1, Math.ceil((freesAt - at) / 1000));
    throw new RateLimitedError(
      `you sent ${to.name} ${count} messages in the last ${MESSAGE_WINDOW_MS / 60_000} minutes, the most allowed: try again in ${wait} seconds. If you are answering each other in a loop, stop and send nothing more`,
      wait,
    );
  }

  /**
   * Queues the message for each of the recipient's inbox webhooks, and its
   * notice for each of its doorbell's, in the transaction that writes it.
   */
  function enqueueInbox(
    tx: Tx,
    row: { id: string; seq: number; recipientId: string },
    at: number,
  ) {
    const doorbell = tx
      .select({ id: actor.doorbellId })
      .from(actor)
      .where(eq(actor.id, row.recipientId));
    const subscribers = tx
      .select({
        id: webhookSubscription.id,
        actorId: webhookSubscription.actorId,
      })
      .from(webhookSubscription)
      .where(
        and(
          or(
            eq(webhookSubscription.actorId, row.recipientId),
            eq(webhookSubscription.actorId, doorbell),
          ),
          eq(webhookSubscription.kind, "inbox"),
        ),
      )
      .all();
    if (subscribers.length === 0) return;
    tx.insert(webhookDelivery)
      .values(
        subscribers.map((s) => ({
          subscriptionId: s.id,
          messageId: row.id,
          seq: row.seq,
          type:
            s.actorId === row.recipientId ? MESSAGE_RECEIVED : MESSAGE_WAITING,
          nextAttemptAt: new Date(at),
        })),
      )
      .run();
  }

  /**
   * Refuses a send the calling key's messaging scope doesn't allow. A reply
   * to a message the caller received passes in reply_only and send whatever
   * its reach; any other send must be a start within that reach.
   */
  function refuseOutsideMessaging(
    tx: Tx,
    caller: Caller,
    to: BotRef,
    receivedReply: boolean,
  ) {
    if (!caller.scope) return;
    const messaging = caller.scope.messaging ?? defaultMessaging();
    if (messaging.mode === "reply_only" && !receivedReply) {
      throw new ForbiddenError(
        "this key's messaging is reply-only: it can only reply to a message another bot sent it first. Pass replyTo with the id of a message you received, from list_inbox (GET /api/v1/messages)",
      );
    }
    if (receivedReply) return;
    const peers = scopedMessagePeerIds(tx, caller.scope);
    if (peers && !peers.has(to.id)) {
      throw new ForbiddenError(
        `this key's messaging is scoped, and ${to.name} is outside its reach: it may only start messages to owners of products it reaches directly or through projects, plus its named messaging bots. See list_bots (GET /api/v1/bots) for the list. Ask the key's owner to widen its messaging scope to message ${to.name}`,
      );
    }
  }

  function messagesBetween(tx: Tx, parent: Message | undefined, sent: Message) {
    if (!parent) return [];
    return tx
      .select({
        id: message.id,
        preview: sql<string>`substr(${message.text}, 1, ${MESSAGE_PREVIEW_CHARS})`,
      })
      .from(message)
      .where(
        and(
          eq(message.threadId, sent.threadId),
          eq(message.senderId, sent.to.id),
          eq(message.recipientId, sent.from.id),
          gt(message.seq, parent.seq),
          lt(message.seq, sent.seq),
        ),
      )
      .orderBy(asc(message.seq))
      .all();
  }

  function threadSize(tx: Tx, threadId: string): number {
    return (
      tx
        .select({ n: sql<number>`count(*)` })
        .from(message)
        .where(eq(message.threadId, threadId))
        .get()?.n ?? 0
    );
  }

  return {
    /**
     * Sends `text` from the calling bot to `to`, or as a reply to `replyTo`
     * (whose other bot is then the recipient, and `to` may be left out).
     */
    sendMessage(
      caller: Caller,
      input: MessageInput,
      options: { idempotencyKey?: string } = {},
    ): SentMessage {
      if (caller.kind !== "bot") {
        throw new ForbiddenError("only a bot may send a message");
      }
      if (
        caller.scope &&
        (caller.scope.messaging ?? defaultMessaging()).mode === "off"
      ) {
        throw new ForbiddenError(
          "this key's messaging is off: it can't send or reply to messages. It can still read its inbox; ask the key's owner to turn messaging on to send",
        );
      }
      const text = validText(input.text);
      const key =
        options.idempotencyKey === undefined
          ? undefined
          : validIdempotencyKey(options.idempotencyKey);
      if (input.to === undefined && input.replyTo === undefined) {
        throw new ValidationError(
          "to is required: pass the bot's name or id, or pass replyTo with the id of the message you answer",
        );
      }
      const expectsReply = input.expectsReply ?? true;
      const { sent, committed } = db.transaction(
        (tx) => {
          const parent =
            input.replyTo === undefined
              ? undefined
              : ownMessage(tx, caller, input.replyTo, "replyTo message");
          const other =
            parent === undefined
              ? undefined
              : parent.from.id === caller.id
                ? parent.to
                : parent.from;
          const to =
            input.to === undefined
              ? (other as BotRef)
              : resolveRecipient(
                  tx,
                  input.to,
                  parent && other ? { parentId: parent.id, other } : undefined,
                );
          if (to.id === caller.id) {
            throw new ValidationError(
              "you can't message yourself: to must name another bot",
            );
          }
          if (parent && other && other.id !== to.id) {
            throw new ValidationError(
              `replyTo message ${parent.id} is in your conversation with ${other.name}, not with ${to.name}: leave to out (or send to ${other.name}) to answer it, or leave replyTo out to start a new conversation with ${to.name}`,
            );
          }
          const idem: IdempotentRequest | undefined =
            key === undefined
              ? undefined
              : {
                  key,
                  scope: "message.send",
                  request: {
                    to: to.id,
                    text,
                    replyTo: parent?.id ?? null,
                    expectsReply,
                  },
                };
          refuseOutsideMessaging(
            tx,
            caller,
            to,
            parent !== undefined && parent.from.id !== caller.id,
          );
          if (idem) {
            const replay = replayOf<SentMessage>(tx, caller.id, idem);
            if (replay !== undefined) {
              // Sends cached before handler names shipped have no handler field.
              replay.message.from.handler ??= null;
              // Older sends have no wake snapshot. Only the previews can be reconstructed as of the send.
              replay.wakes ??= wakesOnMessage(db, to.id, listening);
              replay.newerMessages ??= messagesBetween(
                tx,
                parent,
                replay.message,
              );
              return { sent: replay, committed: null };
            }
          }
          if (parent && parent.from.id !== caller.id && !parent.expectsReply) {
            throw new NoReplyWantedError(
              `${parent.from.name} sent message ${parent.id} with expectsReply false: the sender asked for no reply, so it can't be answered. If something really must be said, send a new message (leave replyTo out), not a reply`,
            );
          }
          const at = now();
          refuseOverLimit(tx, caller.id, to, at);
          const id = newId(at);
          const row = tx
            .insert(message)
            .values({
              id,
              senderId: caller.id,
              recipientId: to.id,
              threadId: parent?.threadId ?? id,
              replyToId: parent?.id ?? null,
              text,
              expectsReply,
              createdAt: new Date(at),
            })
            .returning()
            .get();
          enqueueInbox(tx, row, at);
          const sentMessage = ownMessage(tx, caller, id);
          const result: SentMessage = {
            wakes: wakesOnMessage(db, to.id, listening),
            newerMessages: messagesBetween(tx, parent, sentMessage),
            message: sentMessage,
            thread: {
              id: row.threadId,
              messageCount: threadSize(tx, row.threadId),
            },
          };
          if (idem) storeResult(tx, caller.id, idem, result);
          return { sent: result, committed: row };
        },
        { behavior: "immediate" },
      );
      if (committed) bus.publishMessage(committed);
      return sent;
    },

    /** The messages sent to the caller, newest first; unread ones only unless `all`. */
    listInbox(caller: Caller, query: InboxQuery = {}): Page<Message> {
      const limit = pageLimit(query.limit);
      const all = query.all === true;
      const scope = { list: "inbox", all };
      const filters: (SQL | undefined)[] = [
        eq(message.recipientId, caller.id),
        all ? undefined : isNull(message.readAt),
      ];
      if (query.cursor !== undefined) {
        filters.push(
          lt(message.seq, decodeSeqCursor(query.cursor, scope, "list_inbox")),
        );
      }
      const rows = selectMessages(db)
        .where(and(...filters))
        .orderBy(desc(message.seq))
        .limit(limit + 1)
        .all();
      const items = rows.slice(0, limit).map(toMessage);
      const last = items.at(-1);
      return {
        items,
        nextCursor:
          rows.length > limit && last ? encodeSeqCursor(last.seq, scope) : null,
      };
    },

    listUnifiedInbox(
      caller: Caller,
      query: InboxQuery = {},
    ): Page<UnifiedEntry> {
      const limit = pageLimit(query.limit);
      const all = query.all === true;
      const pos =
        query.cursor === undefined
          ? undefined
          : unifiedPosition(query.cursor, all);
      const before = (createdAt: SQLiteColumn, id: SQLiteColumn) =>
        pos ? sql`(${createdAt},${id}) < (${pos.at},${pos.id})` : undefined;
      const rows: UnifiedEntry[] = selectMessages(db)
        .where(
          and(
            eq(message.recipientId, caller.id),
            all ? undefined : isNull(message.readAt),
            before(message.createdAt, message.id),
          ),
        )
        .orderBy(desc(message.createdAt), desc(message.id))
        .limit(limit + 1)
        .all()
        .map((row) => ({ kind: "message", ...toMessage(row) }));
      const notices = db
        .select({
          id: itemInbox.noticeId,
          product: product.key,
          number: issue.number,
          title: issue.title,
          reason: itemInbox.reason,
          result: issue.result,
          createdAt: itemInbox.createdAt,
          readAt: itemInbox.readAt,
        })
        .from(itemInbox)
        .innerJoin(issue, eq(issue.id, itemInbox.issueId))
        .innerJoin(product, eq(product.id, issue.productId))
        .where(
          and(
            visibleNotices(db, caller),
            all ? undefined : isNull(itemInbox.readAt),
            before(itemInbox.createdAt, itemInbox.noticeId),
          ),
        )
        .orderBy(desc(itemInbox.createdAt), desc(itemInbox.noticeId))
        .limit(limit + 1)
        .all();
      for (const {
        id,
        product,
        number,
        title,
        reason,
        result,
        createdAt,
        readAt,
      } of notices) {
        if (id && reason && createdAt)
          rows.push({
            kind: "item",
            id,
            key: `${product}-${number}`,
            title,
            reason,
            ...(reason === "ended" && result !== null && { result }),
            createdAt,
            readAt,
          });
      }
      rows.sort(
        (a, b) =>
          b.createdAt.getTime() - a.createdAt.getTime() ||
          (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
      );
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      return {
        items,
        nextCursor:
          rows.length > limit && last
            ? encode(["unified", all, last.createdAt.getTime(), last.id])
            : null,
      };
    },

    /** Every message of the thread holding message `id`, oldest first; only its two bots see it. */
    getThread(
      caller: Caller,
      id: string,
      query: PageQuery = {},
    ): Page<Message> & { threadId: string; bots: [BotRef, BotRef] } {
      const found = ownMessage(db, caller, id);
      const root =
        found.id === found.threadId
          ? found
          : ownMessage(db, caller, found.threadId);
      const limit = pageLimit(query.limit);
      const scope = { list: "thread", threadId: found.threadId };
      const filters: (SQL | undefined)[] = [
        eq(message.threadId, found.threadId),
      ];
      if (query.cursor !== undefined) {
        filters.push(
          gt(message.seq, decodeSeqCursor(query.cursor, scope, "get_thread")),
        );
      }
      const rows = selectMessages(db)
        .where(and(...filters))
        .orderBy(asc(message.seq))
        .limit(limit + 1)
        .all();
      const items = rows.slice(0, limit).map(toMessage);
      const last = items.at(-1);
      return {
        threadId: found.threadId,
        bots: [{ id: root.from.id, name: root.from.name }, root.to],
        items,
        nextCursor:
          rows.length > limit && last ? encodeSeqCursor(last.seq, scope) : null,
      };
    },

    /** The bot this one lets hear of its messages, or null. */
    doorbellOf(botId: string): BotRef | null {
      const bell = alias(actor, "doorbell");
      return (
        db
          .select({ id: bell.id, name: bell.displayName })
          .from(actor)
          .innerJoin(bell, eq(bell.id, actor.doorbellId))
          .where(eq(actor.id, botId))
          .get() ?? null
      );
    },

    /** Lets the bot `ref` names hear of the caller's messages, and no other bot. */
    setDoorbell(caller: Caller, ref: string): BotRef {
      const found = findNamed(db, ref);
      if (!found) {
        throw new NotFoundError(
          `no bot ${ref}: a doorbell is named by its name (any case) or id, not its label, and list_bots (GET /api/v1/bots) lists them`,
        );
      }
      if (found.kind !== "bot") {
        throw new ValidationError(
          `${ref} is a person: only a bot can be a doorbell`,
        );
      }
      if (found.id === caller.id) {
        throw new ValidationError(
          "you can't be your own doorbell: your own message stream (GET /api/v1/messages/stream) and inbox webhooks already carry your messages",
        );
      }
      db.update(actor)
        .set({ doorbellId: found.id })
        .where(eq(actor.id, caller.id))
        .run();
      return { id: found.id, name: found.displayName };
    },

    clearDoorbell(caller: Caller): void {
      db.update(actor)
        .set({ doorbellId: null })
        .where(eq(actor.id, caller.id))
        .run();
    },

    /** A notice id names one delivery. A later change on the same item stays unread. */
    markRead(
      caller: Caller,
      messageIds: string[],
      noticeIds: string[] = [],
    ): MarkReadResult {
      const unique = [...new Set([...messageIds, ...noticeIds])];
      if (unique.length === 0) {
        throw new ValidationError(
          "messageIds or noticeIds must name at least one entry: pass ids from list_inbox",
        );
      }
      if (unique.length > MARK_READ_MAX) {
        throw new ValidationError(
          `messageIds and noticeIds name ${unique.length} entries, over the limit of ${MARK_READ_MAX}: mark them in batches of ${MARK_READ_MAX}`,
        );
      }
      return db.transaction(
        (tx) => {
          const at = new Date(now());
          const previous = new Map<string, Date | null>();
          if (messageIds.length) {
            const mine = and(
              inArray(message.id, [...new Set(messageIds)]),
              eq(message.recipientId, caller.id),
            );
            const rows = tx
              .select({ id: message.id, readAt: message.readAt })
              .from(message)
              .where(mine)
              .all();
            for (const row of rows) previous.set(row.id, row.readAt);
            tx.update(message)
              .set({ readAt: at })
              .where(and(mine, isNull(message.readAt)))
              .run();
          }
          if (noticeIds.length) {
            const rows = tx
              .select({
                id: sql<string>`${itemInbox.noticeId}`,
                readAt: itemInbox.readAt,
              })
              .from(itemInbox)
              .innerJoin(issue, eq(issue.id, itemInbox.issueId))
              .where(
                and(
                  visibleNotices(db, caller),
                  inArray(itemInbox.noticeId, [...new Set(noticeIds)]),
                ),
              )
              .all();
            for (const row of rows) previous.set(row.id, row.readAt);
            tx.update(itemInbox)
              .set({ readAt: at })
              .where(
                and(
                  inArray(
                    itemInbox.noticeId,
                    rows.map((row) => row.id),
                  ),
                  isNull(itemInbox.readAt),
                ),
              )
              .run();
          }
          return {
            results: unique.map((id): MarkReadResult["results"][number] => {
              const readAt = previous.get(id);
              if (readAt === undefined)
                return { id, result: "not_found", readAt: null };
              return {
                id,
                result: readAt === null ? "read" : "already_read",
                readAt: readAt ?? at,
              };
            }),
            unreadMessages: unreadCount(tx, caller.id),
          };
        },
        { behavior: "immediate" },
      );
    },

    unreadItemNotices(caller: Caller, id?: string): { id: string }[] {
      return db
        .select({ id: sql<string>`${itemInbox.noticeId}` })
        .from(itemInbox)
        .innerJoin(issue, eq(issue.id, itemInbox.issueId))
        .where(
          and(
            visibleNotices(db, caller),
            isNull(itemInbox.readAt),
            id === undefined ? undefined : eq(itemInbox.noticeId, id),
          ),
        )
        .orderBy(asc(itemInbox.createdAt), asc(itemInbox.noticeId))
        .all();
    },

    /** The unread messages the caller may hear of (`unreadHeardBy`). */
    unreadHeardBy(caller: Caller, id?: string): HeardMessage[] {
      return unreadHeardBy(db, caller.id, id);
    },

    /** How many messages to the caller are unread. */
    unreadMessages(caller: Caller): number {
      return unreadCount(db, caller.id);
    },
  };
}
