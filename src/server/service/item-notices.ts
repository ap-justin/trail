import { and, eq, inArray, isNull, or } from "drizzle-orm";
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
};

type Item = Pick<typeof issue.$inferSelect, keyof typeof fields>;

function commentTargets(tx: Tx, item: Item, body: string): Target[] {
  const recipients = new Set([item.createdBy]);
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
  for (const { id, assigneeId, status, waitingOn } of candidates) {
    if (
      assigneeId &&
      (status === "open" || status === "in_progress") &&
      waitingOn === null &&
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

function targets(
  tx: Tx,
  { action, payload }: ActivityEvent,
  issueId: string,
): Target[] {
  if (
    action !== "comment.created" &&
    action !== "issue.created" &&
    action !== "issue.updated"
  ) {
    return [];
  }
  const { status, waitingOn, assigneeId, body } = payload;
  if (action !== "comment.created" && !assigneeId && !status && !waitingOn)
    return [];
  const item = tx.select(fields).from(issue).where(eq(issue.id, issueId)).get();
  if (!item) return [];
  if (action === "comment.created") {
    return typeof body === "string" ? commentTargets(tx, item, body) : [];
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
  if (waitingOn && !assigneeId) return readyTargets(tx, [item]);
  return result;
}

export function enqueueItemNotices(tx: Tx, event: ActivityEvent) {
  const notices: ItemNotice[] = [];
  const sameItemRecipients: string[] = [];
  const queued = { notices, sameItemRecipients };
  const eventItemId =
    event.action === "comment.created"
      ? event.payload.issueId
      : event.subjectId;
  if (typeof eventItemId !== "string") return queued;
  const pending = targets(tx, event, eventItemId).filter(
    ({ botId }) => botId !== event.actorId,
  );
  if (!pending.length) return queued;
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
    const noticeId = newId();
    const mention = reason === "mention";
    const set = {
      noticeId,
      reason,
      createdAt: event.createdAt,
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
    if (!changes) continue;
    notices.push({ id: noticeId, recipientId: botId });
    if (issueId === eventItemId) sameItemRecipients.push(botId);
  }
  return queued;
}
