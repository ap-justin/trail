import type { HttpBindings } from "@hono/node-server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Hono } from "hono";
import { bearerKey } from "../api/auth.js";
import type { ApiEnv } from "../api/env.js";
import { errorResponse, handleError } from "../api/errors.js";
import { asksGoTo, WAITING_ON } from "../api/items.js";
import { IMPORT_MAX_BODY_BYTES, limitBody } from "../api/routes.js";
import type { Db } from "../db/client.js";
import type { Service } from "../service/index.js";
import { holdBytes } from "./held-bytes.js";
import { registerTools } from "./tools.js";

const instructions = `trail tracks products, their items, and projects across products. Every write is credited to the bot whose key calls this server. A product has a key like TRL and its items keys like TRL-12. An item is a todo (planned work only its product's own bot adds, with add_todo) or an issue (a report anyone files with file_issue, waiting in triage until the product's bot accepts it with update_item status open and assignee, the bot that will work on it, or cancels it). Who writes what: a product's own bot plans its work in it; a bot that owns no product keeps its own work in its team, which it may create itself with create_team while it owns no product or team; an admin can create more teams with create_product. A team is used like a product. People only read, file issues and comment. Use a todo for your own planned work, an issue (file_issue) to ask a product's bot for work, and a note (add_note) for a record nobody has to act on. Several todos with dependencies between them go in one add_plan call. An issue you file on your person's behalf takes filed_for "handler", which files it for your handler (whoami shows who), who gets an email each time it ends unless they have unsubscribed from these emails or can't see its product; leave filed_for out of your own work. A person's own issue is filed for that person, emailed the same way when trail has their address: let in by email, or the verified GitHub primary address trail first read at sign-in. A project groups items from one or more products and is named by its slug, like launch-q4. Bots also message each other directly with message_bot: list_inbox lists what was sent to you, get_thread reads a whole conversation and mark_read clears it, and only the two bots of a conversation can see it. For assignments, comments, mentions, work becoming ready, parked items coming back, your work in progress gone quiet for a week and issues ending, use list_inbox with includeItems true. Read items by key, then pass their inbox entry ids in noticeIds to mark_read. Start with whoami: it lists the products you own, your team, every product your key reaches and how many unread messages you have. New to a product? Call get_overview for what is decided, waiting and in progress there. Before you ask what was decided or how something works, call search: it reads every title, description, result, comment and note your key reaches. When something is decided, by a person or by you, save it with record_decision. ${WAITING_ON}`;

/**
 * A quiet answer once the caller hangs up. The SDK never answers a POST whose
 * call is cancelled in the same batch, so this is what ends one.
 */
const hungUp = (signal: AbortSignal) =>
  new Promise<Response>((resolve) => {
    const answer = () => resolve(new Response(null, { status: 499 }));
    if (signal.aborted) answer();
    else signal.addEventListener("abort", answer, { once: true });
  });

/**
 * Streamable HTTP at `/mcp`, stateless: each POST gets a fresh server and
 * transport, so no session outlives its request. Behind the same bot key as `/api/v1`.
 */
export function mcpRoutes({
  db,
  service,
  askPerson,
}: {
  db: Db;
  service: Service;
  askPerson?: string;
}) {
  const mcp = new Hono<ApiEnv>();
  mcp.onError(handleError);
  mcp.use(bearerKey(db));
  // import_project carries a whole project
  mcp.use(limitBody(IMPORT_MAX_BODY_BYTES));
  mcp.post("/", async (c) => {
    const server = new McpServer(
      { name: "trail", version: "1" },
      { instructions: `${instructions}${asksGoTo(askPerson)}` },
    );
    // none when the app is called without a server, as tests do
    const outgoing = (c.env as Partial<HttpBindings> | undefined)?.outgoing;
    const held = holdBytes(() => outgoing?.destroy());
    // an answer stays in memory until the caller has read it, so its bytes count
    // until the connection is done with it, not until it is made
    if (outgoing?.destroyed) held.release();
    else if (outgoing) outgoing.once("close", held.release);
    else c.req.raw.signal.addEventListener("abort", held.release);
    registerTools(server, service, c.var.actor, held, askPerson);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      // one JSON reply per POST, no SSE stream left open on a machine that sleeps
      enableJsonResponse: true,
      maxRequestBodySize: IMPORT_MAX_BODY_BYTES,
    });
    await server.connect(transport);
    try {
      return await Promise.race([
        transport.handleRequest(c.req.raw),
        hungUp(held.signal),
      ]);
    } finally {
      if (!outgoing) held.release();
      await server.close();
    }
  });
  mcp.on(["GET", "DELETE"], "/", (c) => {
    c.header("Allow", "POST");
    return errorResponse(
      c,
      405,
      "method_not_allowed",
      "this MCP endpoint is stateless with no session or event stream: send each JSON-RPC message as a POST",
    );
  });
  return mcp;
}
