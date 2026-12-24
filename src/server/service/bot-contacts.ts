import { and, count, desc, eq, isNotNull, max, or, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import type { Db } from "../db/client.js";
import { activityEvent, actor, comment, issue, message } from "../db/schema.js";
import { compareNames } from "./bot-reach.js";
import { notDue } from "./item-notices.js";

/** When each bot last changed something or sent a message, by bot id; null for one that has done neither. An item it parked coming back by itself doesn't count. With `botId`, that bot's alone. */
export function lastActiveTimes(
  db: Db,
  botId?: string,
): Map<string, Date | null> {
  // seq is commit order, so the newest event is one index probe per bot
  const newestEvent = db
    .select({ at: activityEvent.createdAt })
    .from(activityEvent)
    .where(and(eq(activityEvent.actorId, actor.id), notDue))
    .orderBy(desc(activityEvent.seq))
    .limit(1);
  const newestSent = db
    .select({ at: max(message.createdAt) })
    .from(message)
    .where(eq(message.senderId, actor.id));
  const rows = db
    .select({
      id: actor.id,
      changed: sql<Date | null>`${newestEvent}`.mapWith(
        activityEvent.createdAt,
      ),
      sent: sql<Date | null>`${newestSent}`.mapWith(message.createdAt),
    })
    .from(actor)
    .where(
      and(
        eq(actor.kind, "bot"),
        botId === undefined ? undefined : eq(actor.id, botId),
      ),
    )
    .all();
  return new Map(
    rows.map(({ id, changed, sent }) => [
      id,
      changed && sent && sent > changed ? sent : (changed ?? sent),
    ]),
  );
}

/** What one bot has shared with another, over all time. */
export type BotContact = {
  bot: { id: string; name: string };
  messages: number;
  items: number;
  comments: number;
  total: number;
  lastAt: Date;
};

type Counted = "messages" | "items" | "comments";

/**
 * The bots each bot works with, by bot id: highest total first, then newest
 * contact, then A to Z. A pair is there once it shares an item or a comment, or
 * once each has written to the other; then every message between them counts.
 * With `botId`, that bot's alone.
 */
export function botContacts(db: Db, botId?: string): Map<string, BotContact[]> {
  const bots = new Map(
    db
      .select({ id: actor.id, name: actor.displayName })
      .from(actor)
      .where(eq(actor.kind, "bot"))
      .all()
      .map((bot) => [bot.id, bot]),
  );
  type Side = Record<Counted, number> & { lastAt: number };
  /** what `from` did towards `to` */
  const sides = new Map<string, Map<string, Side>>();
  const sideOf = (from: string, to: string) => sides.get(from)?.get(to);
  const add = (
    what: Counted,
    from: string,
    to: string | null,
    n: number,
    lastAt: Date | null,
  ) => {
    if (to === null || from === to || !bots.has(from) || !bots.has(to)) return;
    const side = sideOf(from, to) ?? {
      messages: 0,
      items: 0,
      comments: 0,
      lastAt: 0,
    };
    side[what] += n;
    side.lastAt = Math.max(side.lastAt, lastAt?.getTime() ?? 0);
    sides.set(from, (sides.get(from) ?? new Map()).set(to, side));
  };

  for (const row of messageCounts(db, botId))
    add("messages", row.senderId, row.recipientId, row.n, row.lastAt);
  for (const row of itemCounts(db, botId))
    add("items", row.createdBy, row.assigneeId, row.n, row.lastAt);
  for (const row of commentCounts(db, botId)) {
    add("comments", row.authorId, row.createdBy, row.n, row.lastAt);
    // an item its creator is assigned to is one bot's item, so its comment counts once
    if (row.assigneeId !== row.createdBy)
      add("comments", row.authorId, row.assigneeId, row.n, row.lastAt);
  }

  const contacts = new Map<string, BotContact[]>();
  for (const id of botId === undefined ? bots.keys() : [botId]) {
    const own: BotContact[] = [];
    for (const [otherId, bot] of bots) {
      const out = sideOf(id, otherId);
      const back = sideOf(otherId, id);
      const sum = (what: Counted) => (out?.[what] ?? 0) + (back?.[what] ?? 0);
      const messages = sum("messages");
      const items = sum("items");
      const comments = sum("comments");
      const answered = !!out?.messages && !!back?.messages;
      if (items + comments === 0 && !answered) continue;
      own.push({
        bot,
        messages,
        items,
        comments,
        total: messages + items + comments,
        lastAt: new Date(Math.max(out?.lastAt ?? 0, back?.lastAt ?? 0)),
      });
    }
    own.sort(
      (a, b) =>
        b.total - a.total ||
        b.lastAt.getTime() - a.lastAt.getTime() ||
        compareNames(a.bot.name, b.bot.name),
    );
    contacts.set(id, own);
  }
  return contacts;
}

/** Whether one of these columns holds the bot's id; every row passes without one. */
const involves = (botId: string | undefined, ...columns: SQLiteColumn[]) =>
  botId === undefined
    ? undefined
    : or(...columns.map((column) => eq(column, botId)));

const messageCounts = (db: Db, botId?: string) =>
  db
    .select({
      senderId: message.senderId,
      recipientId: message.recipientId,
      n: count(),
      lastAt: max(message.createdAt),
    })
    .from(message)
    .where(involves(botId, message.senderId, message.recipientId))
    .groupBy(message.senderId, message.recipientId)
    .all();

/** Items by who created and who is assigned to them; a self-assigned one is contact with nobody. */
const itemCounts = (db: Db, botId?: string) =>
  db
    .select({
      createdBy: issue.createdBy,
      assigneeId: issue.assigneeId,
      n: count(),
      lastAt: max(issue.createdAt),
    })
    .from(issue)
    .where(
      and(
        isNotNull(issue.assigneeId),
        involves(botId, issue.createdBy, issue.assigneeId),
      ),
    )
    .groupBy(issue.createdBy, issue.assigneeId)
    .all();

/** Comments by who wrote them and whose item they are on. */
const commentCounts = (db: Db, botId?: string) =>
  db
    .select({
      authorId: comment.authorId,
      createdBy: issue.createdBy,
      assigneeId: issue.assigneeId,
      n: count(),
      lastAt: max(comment.createdAt),
    })
    .from(comment)
    .innerJoin(issue, eq(issue.id, comment.issueId))
    .where(involves(botId, comment.authorId, issue.createdBy, issue.assigneeId))
    .groupBy(comment.authorId, issue.createdBy, issue.assigneeId)
    .all();
