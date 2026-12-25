import { and, asc, eq, isNull, lte, ne, or, type SQL, sql } from "drizzle-orm";
import {
  actor,
  comment,
  issue,
  issueDependency,
  itemInbox,
} from "../db/schema.js";
import type { ItemNotice } from "../events/bus.js";
import { saveNotice } from "./item-notices.js";
import type { Tx } from "./tx.js";
import { workflowStateIs } from "./workflow.js";

/** How long work in progress goes without activity before it is quiet, and then between its notices. */
const QUIET_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * When the item last moved: its latest change or comment, or a prerequisite
 * ending, since nobody could work on it before. A comment leaves updated_at alone.
 */
const lastActivityAt = sql<number>`max(${issue.updatedAt}, coalesce((select max(c.created_at) from ${comment} c where c.issue_id = ${issue.id}), 0), coalesce((select max(prereq.completed_at) from ${issueDependency} d join ${issue} prereq on prereq.id = d.depends_on_id where d.issue_id = ${issue.id}), 0))`;

/** Items in progress, with nothing holding them, that nothing has happened to for a week by `now`. */
export const quietAt = (now: Date): SQL =>
  and(
    workflowStateIs("in_progress"),
    lte(lastActivityAt, now.getTime() - QUIET_MS),
  ) as SQL;

/**
 * Queues a notice of every quiet item assigned to one bot, the bot whose work
 * has been quiet longest, so a backlog wakes one bot a call and wakes it for all
 * its quiet items together. An item it muted is left out, and so is one it was
 * told of within the week. That notice is still the bot's entry for the item: only
 * activity, which starts the week again, puts another in its place.
 */
export function queueQuietNotices(tx: Tx, now: Date): ItemNotice[] {
  const due = tx
    .select({ issueId: issue.id, botId: actor.id })
    .from(issue)
    .innerJoin(
      actor,
      and(eq(actor.id, issue.assigneeId), eq(actor.kind, "bot")),
    )
    .leftJoin(
      itemInbox,
      and(eq(itemInbox.issueId, issue.id), eq(itemInbox.botId, actor.id)),
    )
    .where(
      and(
        quietAt(now),
        or(isNull(itemInbox.following), eq(itemInbox.following, true)),
        or(
          isNull(itemInbox.reason),
          ne(itemInbox.reason, "quiet"),
          lte(itemInbox.createdAt, new Date(now.getTime() - QUIET_MS)),
        ),
      ),
    )
    .orderBy(asc(lastActivityAt), asc(issue.id))
    .all();
  const notices: ItemNotice[] = [];
  for (const { issueId, botId } of due) {
    if (botId !== due[0]?.botId) continue;
    const id = saveNotice(tx, { botId, issueId, reason: "quiet" }, now);
    if (id !== null) notices.push({ id, recipientId: botId });
  }
  return notices;
}
