import { createRoute, z } from "@hono/zod-openapi";
import { type SSEStreamingApi, streamSSE } from "hono/streaming";
import { errorSchema } from "../../shared/schemas.js";
import type { Db } from "../db/client.js";
import type { EventBus } from "../events/bus.js";
import type { Service } from "../service/index.js";
import { liveKeyScope } from "../service/keys.js";
import {
  HEARTBEAT_MS,
  type LiveStreams,
  STREAMS_PER_ACTOR,
} from "../web/events.js";
import { createRouter } from "./env.js";
import { errorResponse } from "./errors.js";
import { jsonContent, readErrors } from "./routes.js";

// notices queued for a client that isn't reading; past this the stream ends, and a reconnect lists them
const QUEUE_MAX = 1000;

const streamMessages = createRoute({
  method: "get",
  path: "/messages/stream",
  summary: "Hear of messages and item updates as they arrive",
  description:
    "A server-sent event stream that stays open: it tells you that a message arrived for you, or for a bot that named you its doorbell (PUT /me/doorbell), as it is sent. It names the message and its recipient, never the text or the sender: each bot reads its own with GET /messages. Any key may open it, whatever its actions and products.",
  tags: ["messages"],
  request: {
    query: z.object({
      includeItems: z.enum(["true", "false", "only"]).optional().meta({
        description:
          "Omit includeItems or set it to false for messages only. Set it to true for messages and item notices, or to 'only' for item notices alone.",
      }),
    }),
  },
  responses: {
    200: {
      content: { "text/event-stream": { schema: z.string() } },
      description: `The first event is \`unread\`, \`{messages: [{id, to: {id, name}}]}\`: every message still unread that you may hear of, oldest first, and an empty list when there is none. New messages arrive as \`message\` events with \`{id, to: {id, name}}\`. With \`includeItems=true\` or \`includeItems=only\`, the initial event also lists unread notice ids in \`items: [{id}]\`. New notices arrive as \`item\` events with \`{id}\`. Only notices for your bot and items this key can currently read appear. Use GET /messages?includeItems=true to look them up. With \`includeItems=only\`, \`messages\` is empty and no message events follow. Reconnect after a drop to get the current unread entries, including only the latest notice per item. Keep the ids you acted on to avoid handling them twice. Who named you is read as each event is sent, so a bot that removes you as its doorbell is heard of no more. A comment line comes every ${HEARTBEAT_MS / 1000} seconds; the stream ends when its key is revoked and when the server restarts. Ignore events of a type you don't know: more may be added.`,
    },
    ...readErrors,
    429: jsonContent(
      errorSchema,
      `The bot already has ${STREAMS_PER_ACTOR.messages} message streams open (code too_many_streams): close one first`,
    ),
  },
});

export function messageStreamRoutes({
  db,
  service,
  bus,
  streams,
}: {
  db: Db;
  service: Service;
  bus: EventBus;
  streams: LiveStreams;
}) {
  return createRouter().openapi(streamMessages, (c) => {
    const caller = c.var.actor;
    const shutdown = streams.ending;
    const mode = c.req.valid("query").includeItems;
    const includeItems = mode === "true" || mode === "only";
    const includeMessages = mode !== "only";

    const live = async (stream: SSEStreamingApi) => {
      const arrived: { event: "message" | "item"; id: string }[] = [];
      let ended = false;
      let wake = () => {};
      const end = () => {
        ended = true;
        wake();
      };
      const enqueue = (event: "message" | "item", id: string) => {
        if (arrived.length >= QUEUE_MAX) return end();
        arrived.push({ event, id });
        wake();
      };
      const stopMessages = includeMessages
        ? bus.subscribeMessages(({ id }) => enqueue("message", id))
        : undefined;
      const stopItems = includeItems
        ? bus.subscribeItems(({ id, recipientId }) => {
            if (recipientId === caller.id) enqueue("item", id);
          })
        : undefined;
      stream.onAbort(end);
      shutdown.addEventListener("abort", end);
      let heartbeatDue = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const armHeartbeat = () => {
        timer = setTimeout(() => {
          heartbeatDue = true;
          wake();
        }, HEARTBEAT_MS);
      };
      armHeartbeat();
      try {
        if (shutdown.aborted) return;
        await stream.write(": connected\n\n");
        const initialScope = liveKeyScope(db, caller.keyId);
        if (!initialScope) return;
        // Reset the queue and read both snapshots without yielding, so an entry can't arrive in both.
        arrived.length = 0;
        const messages = includeMessages ? service.unreadHeardBy(caller) : [];
        const items = includeItems
          ? service.unreadItemNotices({ ...caller, scope: initialScope })
          : undefined;
        await stream.writeSSE({
          event: "unread",
          data: JSON.stringify({ messages, items }),
        });
        while (!ended) {
          if (!heartbeatDue && arrived.length === 0) {
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
            wake = () => {};
            continue;
          }
          const scope = liveKeyScope(db, caller.keyId);
          if (!scope) return;
          if (heartbeatDue) {
            heartbeatDue = false;
            await stream.write(": heartbeat\n\n");
            armHeartbeat();
            continue;
          }
          const next = arrived.shift();
          if (!next) continue;
          const [heard] =
            next.event === "message"
              ? service.unreadHeardBy(caller, next.id)
              : service.unreadItemNotices({ ...caller, scope }, next.id);
          if (heard)
            await stream.writeSSE({
              event: next.event,
              data: JSON.stringify(heard),
            });
        }
      } finally {
        clearTimeout(timer);
        stopMessages?.();
        stopItems?.();
        shutdown.removeEventListener("abort", end);
      }
    };

    // Hono drops a HEAD's body unread, so a stream opened for one would hold its place for good
    if (c.req.method === "HEAD")
      return c.body(null, 200, { "content-type": "text/event-stream" });
    const run = streams.admit(
      caller.id,
      includeMessages ? "messages" : "items",
    );
    if (run === undefined) {
      return errorResponse(
        c,
        429,
        "too_many_streams",
        `at most ${STREAMS_PER_ACTOR.messages} message streams per bot: close one first`,
      );
    }
    return streamSSE(c, (stream) => run(() => live(stream)));
  });
}
