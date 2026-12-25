import { createRoute } from "@hono/zod-openapi";
import { fileSchema } from "../../shared/schemas.js";
import {
  serveFileRoute,
  uploadBody,
  uploadErrors,
  uploadQuery,
} from "../files/routes.js";
import type { Service } from "../service/index.js";
import { createRouter } from "./env.js";
import {
  forbiddenError,
  itemParam,
  jsonContent,
  notFoundError,
  readErrors,
} from "./routes.js";

const uploadFile = createRoute({
  method: "post",
  path: "/items/{key}/files",
  summary: "Upload a file to put on a comment",
  description:
    "The body is the file's raw bytes, at most 10 MB (10485760 bytes), with a Content-Length; its name goes in the query: curl --data-binary @shot.png '…/items/TRL-12/files?name=shot.png'. Any type of file is taken, and what it is comes from its bytes, not its name or Content-Type. The answer's id goes in fileIds of a comment on the same item, by the same bot, within 24 hours; after that a file on no comment is deleted. Until it is posted only you can open it.",
  tags: ["items"],
  request: {
    params: itemParam,
    query: uploadQuery,
    // no schema: in OpenAPI 3.1 raw bytes are the media type alone
    body: { content: { "*/*": {} }, required: true },
  },
  responses: {
    201: jsonContent(fileSchema, "The file, on no comment yet"),
    401: readErrors[401],
    ...forbiddenError("comments"),
    ...notFoundError,
    ...uploadErrors,
  },
});

export function fileRoutes(service: Service) {
  const router = createRouter();
  // listed here, served by the /api/files app
  router.openAPIRegistry.registerPath(serveFileRoute);
  return router.openapi(uploadFile, async (c) =>
    c.json(
      await service.uploadFile(c.var.actor, {
        item: c.req.valid("param").key,
        name: c.req.valid("query").name,
        ...uploadBody(c),
      }),
      201,
    ),
  );
}
