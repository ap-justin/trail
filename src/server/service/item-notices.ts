import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { newId } from "../db/id.js";
import {
  activityEvent,
  actor,
  comment,
  type inboxReasons,
  issue,
  issueDependency,
  itemInbox,
} from "../db/schema.js";
import type { ActivityEvent, ItemNotice } from "../events/bus.js";
import type { Tx } from "./tx.js";
import { foldAscii, isClosed } from "./validate.js";
import { blockedAmong } from "./workflow.js";

type Reason = (typeof inboxReasons)[number];

function mentionedBots(tx: Tx, body: string) {
  const ids = new Set<string>();
  if (!body.includes("@")) return ids;
  const bots = tx
    .select({ id: actor.id, name: actor.displayName })
    .from(actor)
    .where(eq(actor.kind, "bot"))
    .all()
    .map(({ id, name }) => ({ id, name: foldAscii(name) }))
    .sort((a, b) => b.name.length - a.name.length);
  const text = foldAscii(body);
  // A display name can contain spaces or punctuation, or start with another bot's name.
  for (const match of text.matchAll(/(?<![\p{L}\p{M}\p{N}_.+@-])@/gu)) {
    const start = match.index + 1;
    const bot = bots.find(
      ({ name }) =>
        text.startsWith(name, start) &&
        !/^\.?[\p{L}\p{M}\p{N}_-]/u.test(text.slice(start + name.length)),
    );
    if (bot) ids.add(bot.id);
  }
  return ids;
}

type Target = { issueId: string; botId: string; reason: Reason };

const fields = {
  id: issue.id,
  assigneeId: issue.assigneeId,
  createdBy: issue.createdBy,
  status: issue.status,
  type: issue.type,
  waitingOn: issue.waitingOn,
  parkedUntil: issue.parkedUntil,
};

type Item = Pick<typeof issue.$inferSelect, keyof typeof fields>;

function commentTargets(
  tx: Tx,
  item: Item,
  body: string,
  alsoTell: readonly string[],
): Target[] {
  const recipients = new Set([item.createdBy, ...alsoTell]);
  if (item.assigneeId) recipients.add(item.assigneeId);
  const authors = tx
    .selectDistinct({ authorId: comment.authorId })
    .from(comment)
    .where(eq(comment.issueId, item.id))
    .all();
  for (const { authorId } of authors) recipients.add(authorId);
  const followers = tx
    .select({ botId: itemInbox.botId })
    .from(itemInbox)
    .where(and(eq(itemInbox.issueId, item.id), eq(itemInbox.following, true)))
    .all();
  for (const { botId } of followers) recipients.add(botId);
  const mentions = mentionedBots(tx, body);
  for (const id of mentions) recipients.add(id);
  return [...recipients].map((botId) => ({
    botId,
    issueId: item.id,
    reason: mentions.has(botId) ? "mention" : "comment",
  }));
}

function readyTargets(tx: Tx, candidates: Item[]): Target[] {
  const blocked = blockedAmong(tx, candidates);
  const result: Target[] = [];
  for (const candidate of candidates) {
    const { id, assigneeId, status, waitingOn, parkedUntil } = candidate;
    if (
      assigneeId &&
      (status === "open" || status === "in_progress") &&
      waitingOn === null &&
      parkedUntil === null &&
      !blocked.has(id)
    ) {
      result.push({ issueId: id, botId: assigneeId, reason: "ready" });
    }
  }
  return result;
}

function filedAsIssue(tx: Tx, item: Item): boolean {
  // Accepting an issue can change its type to todo. Older items may predate typed creation events.
  const created = tx
    .select({ payload: activityEvent.payload })
    .from(activityEvent)
    .where(
      and(
        eq(activityEvent.subjectId, item.id),
        eq(activityEvent.action, "issue.created"),
      ),
    )
    .limit(1)
    .get();
  return (created?.payload.type ?? item.type) === "issue";
}

/** The events an item's own notice can stand for; its project joins and leaves are news of their own. */
const NOTICE_ACTIONS = ["comment.created", "issue.created", "issue.updated"];

/** Whether the event is an item coming back because its parked time came, which nobody did just then. */
export const isDue = (payload: ActivityEvent["payload"]) =>
  payload.due === true;
/** The events `isDue` says no to, as a query's condition. */
export const notDue = sql`json_extract(${activityEvent.payload}, '$.due') is not 1`;

function targets(
  tx: Tx,
  { action, actorId, payload }: ActivityEvent,
  issueId: string,
  alsoTell: readonly string[],
): Target[] {
  const { status, waitingOn, parkedUntil, assigneeId, body } = payload;
  const due = isDue(payload);
  if (
    action !== "comment.created" &&
    !assigneeId &&
    !status &&
    !waitingOn &&
    !parkedUntil
  )
    return [];
  const item = tx.select(fields).from(issue).where(eq(issue.id, issueId)).get();
  if (!item) return [];
  if (action === "comment.created") {
    return typeof body === "string"
      ? commentTargets(tx, item, body, alsoTell)
      : [];
  }

  if (due) {
    // nobody assigned: the bot that parked it, so that its coming back reaches someone
    const botId = item.assigneeId ?? actorId;
    return [{ issueId, botId, reason: "due" }];
  }

  const result: Target[] = [];
  const ended =
    action === "issue.updated" &&
    isClosed(item.status) &&
    typeof status === "object" &&
    status !== null &&
    "from" in status &&
    status.from !== "done" &&
    status.from !== "canceled";
  const filer = ended && filedAsIssue(tx, item) ? item.createdBy : null;
  if (assigneeId && item.assigneeId && item.assigneeId !== filer) {
    result.push({ issueId, botId: item.assigneeId, reason: "assigned" });
  }
  if (ended) {
    if (filer) result.push({ issueId, botId: filer, reason: "ended" });
    const dependents = tx
      .select(fields)
      .from(issueDependency)
      .innerJoin(issue, eq(issue.id, issueDependency.issueId))
      .where(eq(issueDependency.dependsOnId, issueId))
      .all();
    return result.concat(readyTargets(tx, dependents));
  }
  if ((waitingOn || parkedUntil) && !assigneeId) {
    return readyTargets(tx, [item]);
  }
  return result;
}

/** Puts the notice in the bot's one entry for the item and returns its id, or null when the bot muted the item. */
export function saveNotice(
  tx: Tx,
  { botId, issueId, reason }: Target,
  createdAt: Date,
): string | null {
  const noticeId = newId();
  const mention = reason === "mention";
  const set = {
    noticeId,
    reason,
    createdAt,
    readAt: null,
    ...(mention && { following: true }),
  };
  const { changes } = tx
    .insert(itemInbox)
    .values({ botId, issueId, ...set })
    .onConflictDoUpdate({
      target: [itemInbox.botId, itemInbox.issueId],
      set,
      setWhere: mention
        ? undefined
        : or(isNull(itemInbox.following), eq(itemInbox.following, true)),
    })
    .run();
  return changes ? noticeId : null;
}

/**
 * The assignee an item's reassignment in `events` took it from, or null. A
 * comment saved in the same write notifies them too, but by the time its
 * notices are worked out the item's row names only the new assignee.
 */
export function takenFrom(
  events: { action: string; payload?: Record<string, unknown> }[],
) {
  const change = events.find(
    (e) => e.action === "issue.updated" && e.payload?.assigneeId,
  )?.payload?.assigneeId as { from: string | null } | undefined;
  return change?.from ?? null;
}

/** A bot told of an item by an earlier event of the same write. */
export type Told = Pick<Target, "botId" | "issueId">;

/**
 * Queues the event's notices. `told` collects who was told of which item across
 * one write's events: a later event still updates the bot's one entry for the
 * item, and `sameItemRecipients` names everyone told of it so far. `alsoTell`
 * names bots a comment notifies though the item's row no longer does: the
 * assignee it was taken from, the bot whose ask it answers.
 */
export function enqueueItemNotices(
  tx: Tx,
  event: ActivityEvent,
  told: Told[],
  alsoTell: readonly string[] = [],
) {
  const notices: (ItemNotice & { issueId: string })[] = [];
  if (!NOTICE_ACTIONS.includes(event.action)) {
    return { notices, sameItemRecipients: [] };
  }
  const eventItemId =
    event.action === "comment.created"
      ? event.payload.issueId
      : event.subjectId;
  const queued = () => ({
    notices,
    sameItemRecipients: told
      .filter(({ issueId }) => issueId === eventItemId)
      .map(({ botId }) => botId),
  });
  if (typeof eventItemId !== "string") return queued();
  const pending = targets(tx, event, eventItemId, alsoTell).filter(
    // a bot isn't told of what it did, but an item it parked coming back is news to it too
    ({ botId }) => botId !== event.actorId || isDue(event.payload),
  );
  if (!pending.length) return queued();
  const ids = pending.map((row) => row.botId);
  const bots = new Set(
    tx
      .select({ id: actor.id })
      .from(actor)
      .where(and(eq(actor.kind, "bot"), inArray(actor.id, ids)))
      .all()
      .map((row) => row.id),
  );
  for (const { botId, issueId, reason } of pending) {
    if (!bots.has(botId)) continue;
    const id = saveNotice(tx, { botId, issueId, reason }, event.createdAt);
    if (id === null) continue;
    notices.push({ id, recipientId: botId, issueId });
    told.push({ botId, issueId });
  }
  return queued();
}
