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
  summary: "Hear of messages as they arrive",
  description:
    "A server-sent event stream that stays open: it tells you that a message arrived for you, or for a bot that named you its doorbell (PUT /me/doorbell), as it is sent. It names the message and its recipient, never the text or the sender: each bot reads its own with GET /messages. Any key may open it, whatever its actions and products.",
  tags: ["messages"],
  responses: {
    200: {
      content: { "text/event-stream": { schema: z.string() } },
      description: `The first event is \`unread\`, \`{messages: [{id, to: {id, name}}]}\`: every message still unread that you may hear of, oldest first, and an empty list when there is none. Each later one is \`message\`, \`{id, to: {id, name}}\`: one that just arrived. After a dropped connection, connect again: the new \`unread\` lists what you missed, along with any message you heard of that its recipient has not marked read, so keep the ids you acted on. Who named you is read as each event is sent, so a bot that removes you as its doorbell is heard of no more. A comment line comes every ${HEARTBEAT_MS / 1000} seconds; the stream ends when its key is revoked and when the server restarts. Ignore events of a type you don't know: more may be added.`,
    },
    401: readErrors[401],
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

    const live = async (stream: SSEStreamingApi) => {
      const arrived: string[] = [];
      let ended = false;
      let wake = () => {};
      const end = () => {
        ended = true;
        wake();
      };
      const unsubscribe = bus.subscribeMessages(({ id }) => {
        if (arrived.length >= QUEUE_MAX) return end();
        arrived.push(id);
        wake();
      });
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
        // no await between the two, so each message is in the list or still to come, never both
        arrived.length = 0;
        const messages = service.unreadHeardBy(caller);
        await stream.writeSSE({
          event: "unread",
          data: JSON.stringify({ messages }),
        });
        while (!ended) {
          if (heartbeatDue || arrived.length > 0) {
            if (liveKeyScope(db, caller.keyId) === undefined) return;
          }
          if (heartbeatDue) {
            heartbeatDue = false;
            await stream.write(": heartbeat\n\n");
            armHeartbeat();
            continue;
          }
          const id = arrived.shift();
          if (id !== undefined) {
            const [heard] = service.unreadHeardBy(caller, id);
            if (heard) {
              await stream.writeSSE({
                event: "message",
                data: JSON.stringify(heard),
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
        clearTimeout(timer);
        unsubscribe();
        shutdown.removeEventListener("abort", end);
      }
    };

    // Hono drops a HEAD's body unread, so a stream opened for one would hold its place for good
    if (c.req.method === "HEAD")
      return c.body(null, 200, { "content-type": "text/event-stream" });
    const run = streams.admit(caller.id, "messages");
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
