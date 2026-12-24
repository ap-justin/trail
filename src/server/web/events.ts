import { createRoute, z } from "@hono/zod-openapi";
import { and, eq, inArray, isNotNull, max } from "drizzle-orm";
import { type SSEStreamingApi, streamSSE } from "hono/streaming";
import { errorSchema, eventsQuerySchema } from "../../shared/schemas.js";
import { errorResponse } from "../api/errors.js";
import { jsonContent } from "../api/routes.js";
import type { TrailAuth } from "../auth/auth.js";
import { inviteOf } from "../auth/identity.js";
import type { Db } from "../db/client.js";
import {
  activityEvent,
  actor,
  type IssueStatus,
  invite,
  issue,
  productMember,
  projectProduct,
} from "../db/schema.js";
import type {
  AccessNotice,
  ActivityEvent,
  ActorUpdate,
  EventBus,
  WorkflowNotice,
} from "../events/bus.js";
import type { FeedFilters } from "../service/paging.js";
import { entriesByEvent, type IssueChanges, productRefs } from "./entries.js";
import { createWebRouter, type Member } from "./env.js";
import { eventsAfter, feedFilters, ofItemType } from "./feed.js";
import { visibleIds } from "./visible.js";

// under the idle timeout of Fly's proxy, which drops a stream that sends nothing
export const HEARTBEAT_MS = 15_000;
// a resume further back than this is told to refetch /feed instead
const REPLAY_MAX = 500;
// events queued for a client that isn't reading; past this it is told to refetch, and dropped
const QUEUE_MAX = 1000;
/** Item-only and message streams share one cap per bot. People have separate feed and actor caps. */
export const STREAMS_PER_ACTOR = {
  // a few feed pages plus a reconnect's overlap: each stream projects every event
  // through the one SQLite connection, and re-checks its session
  feed: 5,
  // one per open tab: 20 tabs' session re-checks every HEARTBEAT_MS cost one read a
  // person per 0.75 s, and a member's stream also reads their products once per
  // workflow notice, plus the project's for a reorder
  actors: 20,
  // one listener, and room for a reconnect the server hasn't seen the old stream end for
  messages: 3,
} as const;

type StreamKind = keyof typeof STREAMS_PER_ACTOR | "items";

/**
 * The event streams open in this process: per actor, at most
 * STREAMS_PER_ACTOR per group. `end()` closes all of them.
 */
export class LiveStreams {
  readonly #ending = new AbortController();
  readonly #open = new Map<string, number>();
  readonly #running = new Set<Promise<void>>();

  /** Aborted by `end()`; a stream stops at its next turn. */
  get ending(): AbortSignal {
    return this.#ending.signal;
  }

  /**
   * One more stream of the kind for the actor, or undefined at their cap: the
   * returned function runs the stream's body and frees the slot when it settles.
   */
  admit(actorId: string, kind: StreamKind) {
    const slot = `${kind}:${actorId}`;
    const open = this.#open.get(slot) ?? 0;
    const other =
      kind === "items" ? "messages" : kind === "messages" ? "items" : undefined;
    const shared = other ? (this.#open.get(`${other}:${actorId}`) ?? 0) : 0;
    if (
      open + shared >=
      STREAMS_PER_ACTOR[kind === "items" ? "messages" : kind]
    )
      return undefined;
    this.#open.set(slot, open + 1);
    return async (body: () => Promise<void>) => {
      const running = body();
      this.#running.add(running);
      try {
        await running;
      } finally {
        this.#running.delete(running);
        const left = (this.#open.get(slot) ?? 1) - 1;
        if (left === 0) this.#open.delete(slot);
        else this.#open.set(slot, left);
      }
    };
  }

  /** Whether the actor has a stream of the kind open now. */
  has(actorId: string, kind: StreamKind): boolean {
    return this.#open.has(`${kind}:${actorId}`);
  }

  /** Ends every stream; resolves once each has stopped, and with it its queries. */
  async end() {
    this.#ending.abort();
    await Promise.allSettled(this.#running);
  }
}

const streamEvents = createRoute({
  method: "get",
  path: "/events",
  request: {
    query: eventsQuerySchema,
    headers: z.object({ "last-event-id": z.string().optional() }),
  },
  responses: {
    200: {
      content: { "text/event-stream": { schema: z.string() } },
      description:
        "Feed entries as they happen, each event's seq its id; Last-Event-ID resumes after that seq. A `reset` event means the client is too far behind: refetch /feed. An `actor` event, `{actorId, photoUrl, title}` with no id, says an actor's photo or a bot's title was set, replaced or removed, and carries both as they are now (each null when unset; title always null on a person), so the latest event for an actor is its whole state: sent whatever the stream's filters, but only to a viewer who can see that actor (the person who runs this trail sees all; a member sees themselves, bots acting in their products and people who share a product with them), and it is not a feed entry, so Last-Event-ID never replays it. A `work` event, `{productKey}` with no id, says what /working-now shows for that product may have changed: an item was created in progress, moved into or out of in_progress, or otherwise updated (a new title or assignee, say) while in progress, or the product was imported. Sent whatever the stream's filters, after any entry the batch carries (one per product per batch), only for a product the viewer sees, so a client can re-read /working-now; it is never replayed. A `waiting` event, `{productKey}` with no id, says what /waiting-on-you shows for that product may have changed: a wait was set, its ask changed, or it was cleared (by hand, by the move to done or canceled, or by a turn into a note), an item that waits was otherwise updated (a new title, say), a product was renamed while one of its items waits, or the product was imported. Sent the same way as `work`, after it when both are, so a client can re-read /waiting-on-you; it is never replayed. A `progress` event, `{productKey}` with no id, says what /since-last-visit shows for that product may have changed: an item moved into or out of in_progress or done, an item in either was otherwise updated (a new title, say), or the product was renamed or imported. Sent the same way, after `work` and `waiting`, so a client can re-read /since-last-visit; it is never replayed. An `access` event, `{}` with no id, says the products the viewer's invite lists were set (possibly to the same list), so a client can re-read /me, /feed, /working-now, /waiting-on-you and /since-last-visit, or the invite was removed, in which case the stream ends after it, a reconnect is refused, and /me, the one re-read that answers, shows no one signed in. Sent only to that member's own streams, whatever their filters, never to the owner or anyone else, and never replayed. With only=actors the stream carries `actor`, `access` and `workflow` events and heartbeats alone. A `workflow` event, `{}` with no id, is sent on those streams only: an item was created, updated (its status, wait, type or dependencies, say), or added to or removed from a project, or a product was imported, in a product the viewer sees, or the order changed in a project the viewer sees, so a client can re-read the project or item it shows. A comment sends none, and neither does an item finishing in a product the viewer can't see, even when it unblocks one they can. One write sends at most one. It names no item, product or project, and is never replayed.",
    },
    404: jsonContent(errorSchema, "No such product or project to filter by"),
    429: jsonContent(
      errorSchema,
      `The person already has ${STREAMS_PER_ACTOR.feed} streams open, or ${STREAMS_PER_ACTOR.actors} with only=actors, which are counted apart: close one first`,
    ),
  },
});

/** A seq from Last-Event-ID; anything else starts the stream live. */
function resumeSeq(header: string | undefined): number | undefined {
  if (header === undefined || !/^\d{1,15}$/.test(header)) return undefined;
  return Number(header);
}

/**
 * The ids of the products the member sees now, or "all" for the owner: read at
 * each batch of events, so a product taken away stops at once.
 */
function productsNow(db: Db, member: Member): Set<string> | "all" {
  if (member.kind === "owner") return "all";
  const rows = db
    .select({ productId: productMember.productId })
    .from(productMember)
    .innerJoin(invite, eq(invite.id, productMember.inviteId))
    .where(inviteOf(member.actor))
    .all();
  return new Set(rows.map((r) => r.productId));
}

/**
 * Whether a viewer of `visible` products may see the event: one of a visible
 * product, or a project's own (no product) when the project draws from one.
 */
function mayShow(
  db: Db,
  event: Pick<ActivityEvent, "productId" | "projectId">,
  visible: Set<string> | "all",
): boolean {
  if (event.productId !== null) {
    return visible === "all" || visible.has(event.productId);
  }
  if (event.projectId === null) return false;
  if (visible === "all") return true;
  if (visible.size === 0) return false;
  return (
    db
      .select({ one: projectProduct.projectId })
      .from(projectProduct)
      .where(
        and(
          eq(projectProduct.projectId, event.projectId),
          inArray(projectProduct.productId, [...visible]),
        ),
      )
      .limit(1)
      .all().length > 0
  );
}

/**
 * Whether the member may hear of this actor's photo or title changing: the owner hears of
 * everyone; a member of themselves, of a bot acting in one of their products
 * (`botsActingIn`'s rule in feed.ts) and of a person who shares a product with
 * them, the owner being in every product. Read at each delivery, so a product
 * taken away stops it at once.
 */
function mayHearOf(db: Db, member: Member, actorId: string): boolean {
  const visible = productsNow(db, member);
  if (visible === "all" || actorId === member.actor.id) return true;
  if (visible.size === 0) return false;
  const row = db.select().from(actor).where(eq(actor.id, actorId)).get();
  if (!row) return false;
  if (row.kind === "bot") {
    return (
      db
        .select({ one: activityEvent.id })
        .from(activityEvent)
        .where(
          and(
            eq(activityEvent.actorId, actorId),
            inArray(activityEvent.productId, [...visible]),
          ),
        )
        .limit(1)
        .all().length > 0
    );
  }
  if (row.isOwner) return true;
  const theirs = db
    .select({ productId: productMember.productId })
    .from(productMember)
    .innerJoin(invite, eq(invite.id, productMember.inviteId))
    .where(
      row.githubId === null
        ? eq(invite.email, row.email ?? "")
        : eq(invite.githubId, row.githubId),
    )
    .all();
  return theirs.some((r) => visible.has(r.productId));
}

/** Whether the notice names the invite `member` is let in through, as `inviteOf` matches it; never the owner, who has none. */
const isAccessOf = (member: Member, notice: AccessNotice) =>
  member.kind === "member" &&
  (member.actor.githubId === null
    ? notice.email === member.actor.email
    : notice.githubId === member.actor.githubId);

const matches = (filters: FeedFilters, event: ActivityEvent) =>
  (filters.projectId === null || event.productId === filters.projectId) &&
  (filters.groupId == null || event.projectId === filters.groupId) &&
  (filters.actorId === null || event.actorId === filters.actorId);

/** Those of `events` the type filter keeps, read in one query: the item's type is the row's now. */
function ofType(
  db: Db,
  filters: FeedFilters,
  events: ActivityEvent[],
): ActivityEvent[] {
  if (filters.type == null || events.length === 0) return events;
  const kept = new Set(
    db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(
        and(
          inArray(
            activityEvent.id,
            events.map((e) => e.id),
          ),
          ofItemType(filters.type),
        ),
      )
      .all()
      .map((e) => e.id),
  );
  return events.filter((e) => kept.has(e.id));
}

/**
 * The distinct product ids, in order, of the events that can change Working
 * now among those a viewer of `visible` products sees: an item created in
 * progress, a status change into or out of in_progress, any other update to
 * an item in progress (each bumps its updatedAt, the strip's order), a product
 * imported.
 */
function productsMovingWork(
  db: Db,
  events: ActivityEvent[],
  visible: Set<string> | "all",
): string[] {
  const candidates = events.filter(
    (e) => e.productId !== null && mayShow(db, e, visible),
  );
  const changesOf = (e: ActivityEvent) => e.payload as IssueChanges;
  // an update with no status change carries no status: the item's row says whether it is in progress
  const statusKept = candidates.filter(
    (e) => e.action === "issue.updated" && changesOf(e).status == null,
  );
  const inProgress = new Set(
    statusKept.length === 0
      ? []
      : db
          .select({ id: issue.id })
          .from(issue)
          .where(
            and(
              inArray(
                issue.id,
                statusKept.map((e) => e.subjectId),
              ),
              eq(issue.status, "in_progress"),
            ),
          )
          .all()
          .map((r) => r.id),
  );
  const movesWork = (e: ActivityEvent) => {
    switch (e.action) {
      case "product.imported":
        return true;
      case "issue.created":
        return e.payload.status === "in_progress";
      case "issue.updated": {
        const { status } = changesOf(e);
        if (status != null) {
          return status.from === "in_progress" || status.to === "in_progress";
        }
        return inProgress.has(e.subjectId);
      }
      default:
        return false;
    }
  };
  return [
    ...new Set(candidates.filter(movesWork).map((e) => e.productId as string)),
  ];
}

/**
 * The distinct product ids, in order, of the events that can change what
 * /waiting-on-you shows among those a viewer of `visible` products sees: an
 * item created waiting, a wait set, changed or cleared, any other update to an
 * item that waits (a new title, say), a product renamed while one of its items
 * waits, a product imported.
 */
function productsMovingWaits(
  db: Db,
  events: ActivityEvent[],
  visible: Set<string> | "all",
): string[] {
  const candidates = events.filter(
    (e) => e.productId !== null && mayShow(db, e, visible),
  );
  const changesOf = (e: ActivityEvent) => e.payload as IssueChanges;
  // an update with no wait change carries no wait: the item's row says whether it waits
  const waitKept = candidates.filter(
    (e) => e.action === "issue.updated" && changesOf(e).waitingOn === undefined,
  );
  const waiting = new Set(
    waitKept.length === 0
      ? []
      : db
          .select({ id: issue.id })
          .from(issue)
          .where(
            and(
              inArray(
                issue.id,
                waitKept.map((e) => e.subjectId),
              ),
              isNotNull(issue.waitingOn),
            ),
          )
          .all()
          .map((r) => r.id),
  );
  const renamed = candidates.filter(
    (e) => e.action === "product.updated" && isRename(e),
  );
  const withWaits = new Set(
    renamed.length === 0
      ? []
      : db
          .selectDistinct({ id: issue.productId })
          .from(issue)
          .where(
            and(
              inArray(
                issue.productId,
                renamed.map((e) => e.productId as string),
              ),
              isNotNull(issue.waitingOn),
            ),
          )
          .all()
          .map((r) => r.id),
  );
  const movesWaits = (e: ActivityEvent) => {
    switch (e.action) {
      case "product.imported":
        return true;
      case "product.updated":
        return isRename(e) && withWaits.has(e.productId as string);
      case "issue.created":
        return e.payload.waitingOn != null;
      case "issue.updated":
        return changesOf(e).waitingOn !== undefined || waiting.has(e.subjectId);
      default:
        return false;
    }
  };
  return [
    ...new Set(candidates.filter(movesWaits).map((e) => e.productId as string)),
  ];
}

/** Whether a product.updated changes the name or key the lists show it by. */
const isRename = ({ payload }: ActivityEvent) =>
  payload.name !== undefined || payload.key !== undefined;

/**
 * The distinct product ids, in order, of the events that can change what
 * /since-last-visit shows among those a viewer of `visible` products sees: any
 * update to an item now in progress or done, one moved out of either, a
 * product renamed or imported.
 */
function productsMovingProgress(
  db: Db,
  events: ActivityEvent[],
  visible: Set<string> | "all",
): string[] {
  const counted: IssueStatus[] = ["in_progress", "done"];
  const candidates = events.filter(
    (e) => e.productId !== null && mayShow(db, e, visible),
  );
  const updated = candidates.filter((e) => e.action === "issue.updated");
  const nowCounted = new Set(
    updated.length === 0
      ? []
      : db
          .select({ id: issue.id })
          .from(issue)
          .where(
            and(
              inArray(
                issue.id,
                updated.map((e) => e.subjectId),
              ),
              inArray(issue.status, counted),
            ),
          )
          .all()
          .map((r) => r.id),
  );
  const movesProgress = (e: ActivityEvent) => {
    switch (e.action) {
      case "product.imported":
        return true;
      case "product.updated":
        return isRename(e);
      case "issue.updated": {
        const { status } = e.payload as IssueChanges;
        return (
          nowCounted.has(e.subjectId) ||
          (status != null && counted.includes(status.from))
        );
      }
      default:
        return false;
    }
  };
  return [
    ...new Set(
      candidates.filter(movesProgress).map((e) => e.productId as string),
    ),
  ];
}

export const newestSeq = (db: Db) =>
  db
    .select({ seq: max(activityEvent.seq) })
    .from(activityEvent)
    .get()?.seq ?? 0;

export function eventRoutes(
  db: Db,
  bus: EventBus,
  auth: TrailAuth,
  streams: LiveStreams,
) {
  return createWebRouter().openapi(streamEvents, (c) => {
    const member = c.var.member;
    const query = c.req.valid("query");
    const kind = query.only === "actors" ? "actors" : "feed";
    // resolved before the stream opens, so a product or project the member can't see is the feed's 404
    const filters = feedFilters(db, member, query);
    // actor events are never replayed, so an actors-only stream has nothing to resume
    const resumeFrom =
      kind === "feed"
        ? resumeSeq(c.req.valid("header")["last-event-id"])
        : undefined;
    const headers = c.req.raw.headers;
    const shutdown = streams.ending;

    /** Whether the session still resolves to this member: signed out or uninvited ends the stream. */
    async function stillLetIn() {
      const viewer = await auth.resolveViewer(headers);
      return (
        (viewer.kind === "member" || viewer.kind === "owner") &&
        viewer.actor.id === member.actor.id
      );
    }

    const live = async (stream: SSEStreamingApi) => {
      const pending: ActivityEvent[] = [];
      let overflowed = false;
      let queuedSeq = 0;
      let wake = () => {};
      const onEvent = (event: ActivityEvent) => {
        if (overflowed) return;
        queuedSeq = Math.max(queuedSeq, event.seq);
        if (pending.length >= QUEUE_MAX) {
          overflowed = true;
          pending.length = 0;
        } else {
          pending.push(event);
        }
        wake();
      };
      // an actors-only stream never hears feed events, so never projects one
      const unsubscribe = kind === "feed" ? bus.subscribe(onEvent) : () => {};
      // one flag however many changes queue, as for access; the feed's pages show no workflow
      let workflowChanged = false;
      const onWorkflow = (notice: WorkflowNotice) => {
        if (workflowChanged) return;
        if (!mayShow(db, notice, productsNow(db, member))) return;
        workflowChanged = true;
        wake();
      };
      const unsubscribeWorkflow =
        kind === "actors" ? bus.subscribeWorkflow(onWorkflow) : () => {};
      // keyed by actor and last-wins, so it stays one entry per actor however
      // far the client falls behind
      const actorUpdates = new Map<string, ActorUpdate>();
      const unsubscribeActors = bus.subscribeActors((update) => {
        actorUpdates.set(update.actorId, update);
        wake();
      });
      // one flag however many changes queue: the client re-reads once
      let accessChanged = false;
      const unsubscribeAccess = bus.subscribeAccess((notice) => {
        if (!isAccessOf(member, notice)) return;
        accessChanged = true;
        wake();
      });
      let ended = false;
      const end = () => {
        ended = true;
        wake();
      };
      stream.onAbort(end);
      shutdown.addEventListener("abort", end);
      // armed once per check, never by an event, so bus traffic can't postpone it
      let checkDue = false;
      let checkTimer: ReturnType<typeof setTimeout> | undefined;
      const armCheck = () => {
        checkTimer = setTimeout(() => {
          checkDue = true;
          wake();
        }, HEARTBEAT_MS);
      };
      armCheck();
      const reset = (seq: number) =>
        stream.writeSSE({
          event: "reset",
          id: String(seq),
          data: JSON.stringify({ reason: "too_far_behind" }),
        });
      try {
        if (shutdown.aborted) return;
        await stream.write(": connected\n\n");
        let lastSeq = 0;
        const send = async (events: ActivityEvent[]) => {
          const fresh = events.filter((e) => e.seq > lastSeq);
          if (fresh.length === 0) return;
          lastSeq = Math.max(...fresh.map((e) => e.seq));
          const visible = productsNow(db, member);
          const shown = ofType(
            db,
            filters,
            fresh.filter((e) => matches(filters, e) && mayShow(db, e, visible)),
          );
          for (const [i, entries] of entriesByEvent(db, shown).entries()) {
            for (const entry of entries) {
              await stream.writeSSE({
                id: String(shown[i]?.seq),
                data: JSON.stringify(entry),
              });
            }
          }
          const workIn = productsMovingWork(db, fresh, visible);
          const waitsIn = productsMovingWaits(db, fresh, visible);
          const progressIn = productsMovingProgress(db, fresh, visible);
          const moved = [...workIn, ...waitsIn, ...progressIn];
          if (moved.length === 0) return;
          const productOf = productRefs(db, moved);
          // without an id: not a feed entry, so Last-Event-ID stays the entries'
          for (const productId of workIn) {
            await stream.writeSSE({
              event: "work",
              data: JSON.stringify({ productKey: productOf(productId).key }),
            });
          }
          for (const productId of waitsIn) {
            await stream.writeSSE({
              event: "waiting",
              data: JSON.stringify({ productKey: productOf(productId).key }),
            });
          }
          for (const productId of progressIn) {
            await stream.writeSSE({
              event: "progress",
              data: JSON.stringify({ productKey: productOf(productId).key }),
            });
          }
        };
        if (resumeFrom !== undefined) {
          const missed = eventsAfter(
            db,
            visibleIds(member),
            filters,
            resumeFrom,
            REPLAY_MAX + 1,
          );
          if (missed.length > REPLAY_MAX) {
            lastSeq = newestSeq(db);
            await reset(lastSeq);
          } else {
            lastSeq = resumeFrom;
            await send(missed);
          }
        }
        while (!ended) {
          if (overflowed) {
            await reset(Math.max(newestSeq(db), queuedSeq));
            return;
          }
          if (checkDue) {
            checkDue = false;
            if (!(await stillLetIn()) || ended) return;
            await stream.write(": heartbeat\n\n");
            armCheck();
            continue;
          }
          if (pending.length > 0) {
            await send(pending.splice(0));
            continue;
          }
          if (accessChanged) {
            accessChanged = false;
            // without an id: not a feed entry, so Last-Event-ID stays the entries'
            await stream.writeSSE({ event: "access", data: "{}" });
            // a removed member's sessions are already gone: end now, not at the next heartbeat
            if (!(await stillLetIn()) || ended) return;
            continue;
          }
          if (workflowChanged) {
            workflowChanged = false;
            await stream.writeSSE({ event: "workflow", data: "{}" });
            continue;
          }
          if (actorUpdates.size > 0) {
            const updates = [...actorUpdates.values()];
            actorUpdates.clear();
            // without an id: not a feed entry, so Last-Event-ID stays the entries'
            for (const { actorId, photoUrl, title } of updates) {
              if (!mayHearOf(db, member, actorId)) continue;
              await stream.writeSSE({
                event: "actor",
                data: JSON.stringify({ actorId, photoUrl, title }),
              });
            }
            continue;
          }
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = () => {};
        }
      } finally {
        clearTimeout(checkTimer);
        unsubscribe();
        unsubscribeActors();
        unsubscribeAccess();
        unsubscribeWorkflow();
        shutdown.removeEventListener("abort", end);
      }
    };

    // Hono drops a HEAD's body unread, so a stream opened for one would hold its place for good
    if (c.req.method === "HEAD")
      return c.body(null, 200, { "content-type": "text/event-stream" });
    const run = streams.admit(member.actor.id, kind);
    if (run === undefined) {
      const which = kind === "feed" ? "live" : "actors-only";
      return errorResponse(
        c,
        429,
        "too_many_streams",
        `at most ${STREAMS_PER_ACTOR[kind]} ${which} streams per person: close one first`,
      );
    }
    return streamSSE(c, (stream) => run(() => live(stream)));
  });
}
