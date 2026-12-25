import { createRoute, z } from "@hono/zod-openapi";
import { type Context, Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import { errorSchema } from "../../shared/schemas.js";
import { bearerKey } from "../api/auth.js";
import { errorResponse, handleError } from "../api/errors.js";
import { jsonContent } from "../api/routes.js";
import type { TrailAuth } from "../auth/auth.js";
import type { Db } from "../db/client.js";
import { fileTypes } from "../db/schema.js";
import type { ActingActor, Service } from "../service/index.js";
import { actingAs } from "../web/visible.js";
import { contentDisposition } from "./name.js";
import type { ByteStream } from "./store.js";

type FileEnv = { Variables: { actor: ActingActor } };

export const FILES_OFF =
  "File storage isn't set up on this trail (code files_off), or isn't answering (code storage_down)";

/** The refusals of an upload, for a person's route and a bot's. */
export const uploadErrors = {
  409: jsonContent(
    errorSchema,
    "Too many of your files are uploaded and on no comment (code too_many_unposted_files)",
  ),
  411: jsonContent(
    errorSchema,
    "No Content-Length header (code length_required)",
  ),
  413: jsonContent(errorSchema, "The file is over 10 MB (10485760 bytes)"),
  415: jsonContent(errorSchema, "The file was sent inside a multipart form"),
  422: jsonContent(
    errorSchema,
    "No name, an empty file (code empty_file), a body of another length than its Content-Length (code length_mismatch), or an upload that stopped halfway (code upload_incomplete)",
  ),
  503: jsonContent(errorSchema, FILES_OFF),
};

export const uploadQuery = z.object({
  name: z.string().min(1).max(4096).meta({
    description:
      "The file's name, percent-encoded. Only its last path part is kept, without control or text-direction characters. It never decides the type the file is served as; a download is saved under it.",
    example: "empty-day.png",
  }),
});

/**
 * The raw bytes of an upload request and the length it declares. The body is
 * passed on as it arrives and never read here; its Content-Type decides
 * nothing, but a multipart form would be stored with its boundaries in it.
 */
export function uploadBody(c: Context): { size: number; body: ByteStream } {
  if (/^\s*multipart\/form-data/i.test(c.req.header("content-type") ?? "")) {
    throw refused(
      c,
      415,
      "unsupported_media_type",
      "the file was sent inside a multipart form: send its raw bytes as the request body (curl --data-binary @shot.png, not -F)",
    );
  }
  const declared = c.req.header("content-length") ?? "";
  if (!/^\d{1,15}$/.test(declared)) {
    throw refused(
      c,
      411,
      "length_required",
      "send the file's size in bytes in a Content-Length header: a body sent in chunks of unknown length is refused",
    );
  }
  return {
    size: Number(declared),
    body: (c.req.raw.body ?? new Blob([]).stream()) as ByteStream,
  };
}

const refused = (
  c: Context,
  status: 411 | 415,
  code: string,
  message: string,
) =>
  new HTTPException(status, { res: errorResponse(c, status, code, message) });

/** The serving route as the /api/v1 document lists it: outside /api/v1, so it names its own server. */
export const serveFileRoute = createRoute({
  method: "get",
  path: "/files/{id}",
  servers: [{ url: "/api" }],
  summary: "Fetch a file on a comment",
  description:
    "The path a file's url holds, under /api rather than /api/v1. Answers the file's bytes to a bot key or a signed-in person who can open the item it is on, checked on every request; a file not posted yet opens only for whoever uploaded it. A PNG, JPEG, GIF or WebP image has its own type, and anything else is application/octet-stream, to download. The ETag never changes, so send it back in If-None-Match to skip bytes you already hold.",
  tags: ["items"],
  request: { params: z.object({ id: z.string() }) },
  responses: {
    200: {
      description: "The file's bytes",
      content: Object.fromEntries(fileTypes.map((type) => [type, {}])),
    },
    304: { description: "The bytes If-None-Match names are still the file's" },
    401: jsonContent(
      errorSchema,
      "No unrevoked bot key and no signed-in invited person",
    ),
    403: jsonContent(
      errorSchema,
      "The key lacks the read action (code forbidden_action)",
    ),
    404: jsonContent(
      errorSchema,
      "No such file, one on an item you can't open, or one somebody else has not posted yet",
    ),
    503: jsonContent(errorSchema, FILES_OFF),
  },
});

/**
 * Sets `actor` to whom the session belongs, when they are let in now, else
 * throws a 401. The session is read without refreshing it, as for photos.
 */
const sessionActor = (auth: TrailAuth) =>
  createMiddleware<FileEnv>(async (c, next) => {
    const viewer = await auth.resolveViewer(c.req.raw.headers);
    if (viewer.kind !== "member" && viewer.kind !== "owner") {
      throw new HTTPException(401, {
        res: errorResponse(
          c,
          401,
          "unauthorized",
          "send Authorization: Bearer <key> with a bot's unrevoked key, or sign in to trail as an invited person",
        ),
      });
    }
    c.set("actor", actingAs(viewer));
    await next();
  });

/** `GET /api/files/:id`: every byte of a file leaves through here or `get_file`, after the item's own access check. */
export function fileRoutes({
  db,
  auth,
  service,
}: {
  db: Db;
  auth: TrailAuth;
  service: Service;
}) {
  const files = new Hono<FileEnv>();
  files.onError(handleError);
  const byKey = bearerKey(db);
  const bySession = sessionActor(auth);
  // a request with a key is that bot's, never also the person whose browser sent it
  files.use((c, next) =>
    c.req.header("authorization") === undefined
      ? bySession(c, next)
      : byKey(c as unknown as Parameters<typeof byKey>[0], next),
  );
  files.get("/:id", async (c) => {
    const { file, read } = service.openFile(c.var.actor, c.req.param("id"));
    const headers: Record<string, string> = {
      // read from the bytes at upload; anything but the four image types is a download
      "Content-Type": file.type,
      "Content-Disposition": contentDisposition(
        file.type === "application/octet-stream" ? "attachment" : "inline",
        file.name,
      ),
      "X-Content-Type-Options": "nosniff",
      // opened directly, a file runs nothing and has no origin, whatever its bytes turn out to be
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cross-Origin-Resource-Policy": "same-origin",
      // a browser may keep the bytes, but asks here, and so has its access checked, before each use
      "Cache-Control": "private, no-cache",
      ETag: `"${file.id}"`,
    };
    if (matches(c.req.header("if-none-match"), headers.ETag as string)) {
      return c.body(null, 304, headers);
    }
    headers["Content-Length"] = String(file.size);
    // Hono answers HEAD through this handler and drops the body, which would leave storage's hanging
    if (c.req.raw.method === "HEAD") return c.body(null, 200, headers);
    return c.body(await read(c.req.raw.signal), 200, headers);
  });
  return files;
}

const matches = (sent: string | undefined, etag: string) =>
  sent
    ?.split(",")
    .map((tag) => tag.trim().replace(/^W\//, ""))
    .some((tag) => tag === etag || tag === "*") ?? false;
