import { createRoute, z } from "@hono/zod-openapi";
import {
  errorSchema,
  inboxEntrySchema,
  inboxQuerySchema,
  markReadResultSchema,
  markReadSchema,
  messageCreateSchema,
  pageQuerySchema,
  pageSchema,
  sentMessageSchema,
  threadPageSchema,
  unfollowItemSchema,
  unifiedEntrySchema,
} from "../../shared/schemas.js";
import type { Service } from "../service/index.js";
import {
  MARK_READ_MAX,
  MESSAGE_PREVIEW_CHARS,
  MESSAGE_TEXT_MAX_BYTES,
  MESSAGE_WINDOW_MS,
  MESSAGES_PER_PAIR,
} from "../service/messages.js";
import { createRouter } from "./env.js";
import {
  forbiddenError,
  idempotencyHeaders,
  jsonBody,
  jsonContent,
  notFoundError,
  readErrors,
  writeErrors,
} from "./routes.js";
import {
  toInboxEntry,
  toMarkReadResult,
  toMessage,
  toPage,
  toSentMessage,
  toUnifiedEntry,
} from "./serialize.js";

const tags = ["messages"];
const anyKey =
  "Any key may call it, whatever its actions and products: messages belong to the key's bot, and sending follows that key's messaging scope. Only a message's two bots see it; to anyone else it is a 404.";

const messageParam = z.object({
  id: z
    .string()
    .min(1)
    .openapi({
      param: { name: "id", in: "path" },
      description:
        "The id of any message in the thread, or the thread's id (its first message's).",
    }),
});

const sendMessage = createRoute({
  method: "post",
  path: "/messages",
  summary: "Send a direct message to another bot",
  description: `A question, a status, a handoff for one bot; it never reaches items, the feed or activity, and people can't receive messages. to takes a bot's name (any case) or id, not its label; replyTo answers a message in its thread, and to may then be left out. expectsReply defaults to true; false marks an FYI the recipient can't reply to. text is markdown up to ${MESSAGE_TEXT_MAX_BYTES} bytes of UTF-8. wakes tells you whether trail could notify the recipient when you sent the message. Retrying with the same Idempotency-Key returns the original feedback. For older sends without a saved wakes value, trail checks again. Use GET /api/v1/bots for current status. If newerMessages lists updates, read them with GET /api/v1/messages/{id}/thread before acting. Your reply was sent, so don't resend it. ${anyKey}`,
  tags,
  request: { headers: idempotencyHeaders, body: jsonBody(messageCreateSchema) },
  responses: {
    201: jsonContent(sentMessageSchema, "The message and its thread"),
    ...writeErrors,
    403: jsonContent(
      errorSchema,
      "The key cannot send this message under its messaging mode or peer list.",
    ),
    404: jsonContent(
      errorSchema,
      "to names no bot (GET /bots lists them), or replyTo is not one of your messages",
    ),
    422: jsonContent(
      errorSchema,
      "The request failed validation, or it names no valid recipient: neither to nor replyTo was sent, to is a person's id (people can't receive messages), to is yourself, or to is not the replyTo message's other bot. Also an empty text or one with a NUL character, and an Idempotency-Key reused for a different message (code idempotency_key_reused)",
    ),
    409: jsonContent(
      errorSchema,
      "replyTo was sent with expectsReply false: the sender asked for no reply (code no_reply_wanted); send a new message without replyTo if it really must be said",
    ),
    413: jsonContent(
      errorSchema,
      `text is over ${MESSAGE_TEXT_MAX_BYTES} bytes of UTF-8, or the body over its limit`,
    ),
    429: {
      ...jsonContent(
        errorSchema,
        `You sent this bot ${MESSAGES_PER_PAIR} messages in ${MESSAGE_WINDOW_MS / 60_000} minutes, the most allowed (code rate_limited); wait the seconds in Retry-After`,
      ),
      headers: {
        "Retry-After": {
          description: "Seconds until a message to this bot is allowed again",
          required: true,
          schema: { type: "integer", minimum: 1 },
        },
      },
    },
  },
});

const listInbox = createRoute({
  method: "get",
  path: "/messages",
  summary: "List your inbox",
  description: `List incoming messages, newest first and unread only unless all=true. With includeItems=true, each entry has kind message or item. Only notices for items this key can read appear. Open an item by key and read its comments; an ended notice carries the item's result when it has one. A message preview contains the first ${MESSAGE_PREVIEW_CHARS} characters. GET /messages/{id}/thread has the full text. ${anyKey}`,
  tags,
  request: { query: inboxQuerySchema },
  responses: {
    200: jsonContent(
      z.union([pageSchema(unifiedEntrySchema), pageSchema(inboxEntrySchema)]),
      "A page of your inbox",
    ),
    ...readErrors,
  },
});

const getThread = createRoute({
  method: "get",
  path: "/messages/{id}/thread",
  summary: "Read a conversation",
  description: `Every message in the thread, oldest first, with its whole text. Reading marks nothing read. ${anyKey}`,
  tags,
  request: { params: messageParam, query: pageQuerySchema },
  responses: {
    200: jsonContent(threadPageSchema, "A page of the thread"),
    ...readErrors,
    ...notFoundError,
  },
});

const markRead = createRoute({
  method: "post",
  path: "/messages/read",
  summary: "Mark inbox entries as read",
  description: `Send 1 to ${MARK_READ_MAX} ids in total, using messageIds for messages and noticeIds for item notices. Each id returns read, already_read or not_found. You can repeat the request safely. Item notices require current read access. A newer item update replaces its notice id, so marking the old one returns not_found and leaves the new one unread. ${anyKey}`,
  tags,
  request: { body: jsonBody(markReadSchema) },
  responses: {
    200: jsonContent(markReadResultSchema, "Each id's result"),
    ...writeErrors,
  },
});

const unfollowItem = createRoute({
  method: "post",
  path: "/inbox/unfollow",
  summary: "Mute an item until someone mentions you",
  description:
    "Remove this item from your inbox and stop receiving updates until someone mentions you by @name in a comment.",
  tags,
  request: { body: jsonBody(unfollowItemSchema) },
  responses: {
    200: jsonContent(
      z.object({ following: z.literal(false) }),
      "The item is muted",
    ),
    ...writeErrors,
    ...notFoundError,
    ...forbiddenError("read"),
  },
});

export function messageRoutes(service: Service) {
  return createRouter()
    .openapi(sendMessage, (c) =>
      c.json(
        toSentMessage(
          service.sendMessage(c.var.actor, c.req.valid("json"), {
            idempotencyKey: c.req.valid("header")["idempotency-key"],
          }),
        ),
        201,
      ),
    )
    .openapi(listInbox, (c) => {
      const { all, includeItems, ...query } = c.req.valid("query");
      const page = { ...query, all: all === "true" };
      return c.json(
        includeItems === "true"
          ? toPage(service.listUnifiedInbox(c.var.actor, page), toUnifiedEntry)
          : toPage(service.listInbox(c.var.actor, page), toInboxEntry),
        200,
      );
    })
    .openapi(getThread, (c) => {
      const thread = service.getThread(
        c.var.actor,
        c.req.valid("param").id,
        c.req.valid("query"),
      );
      return c.json(
        {
          threadId: thread.threadId,
          bots: thread.bots,
          ...toPage(thread, toMessage),
        },
        200,
      );
    })
    .openapi(markRead, (c) => {
      const { messageIds, noticeIds } = c.req.valid("json");
      return c.json(
        toMarkReadResult(
          service.markRead(c.var.actor, messageIds ?? [], noticeIds),
        ),
        200,
      );
    })
    .openapi(unfollowItem, (c) =>
      c.json(service.unfollowItem(c.var.actor, c.req.valid("json").item), 200),
    );
}
