import { createRoute, z } from "@hono/zod-openapi";
import { errorSchema, fileSchema } from "../../shared/schemas.js";
import { jsonContent } from "../api/routes.js";
import type { Db } from "../db/client.js";
import { uploadBody, uploadErrors, uploadQuery } from "../files/routes.js";
import type { Service } from "../service/index.js";
import { createWebRouter } from "./env.js";
import { visibleItem } from "./items.js";
import { actingAs } from "./visible.js";

const uploadFile = createRoute({
  method: "post",
  path: "/items/{key}/files",
  request: {
    params: z.object({ key: z.string().min(1).max(200) }),
    query: uploadQuery,
    body: { content: { "*/*": {} }, required: true },
  },
  responses: {
    201: jsonContent(fileSchema, "The file, on no comment yet"),
    404: jsonContent(errorSchema, "No such item"),
    ...uploadErrors,
  },
});

/** A person's uploads; their comment then names the files by id. */
export function fileRoutes(db: Db, service: Service) {
  return createWebRouter().openapi(uploadFile, async (c) => {
    const member = c.var.member;
    const { row } = visibleItem(db, member, c.req.valid("param").key);
    const file = await service.uploadFile(actingAs(member), {
      item: row.id,
      name: c.req.valid("query").name,
      ...uploadBody(c),
    });
    return c.json(file, 201);
  });
}
