import { useQueryClient } from "@tanstack/react-query";
import { useBlocker } from "@tanstack/react-router";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ApiError, api } from "@/lib/api";
import type { WebItemView } from "@/lib/api-types";
import { createTray, hasUnposted } from "@/lib/comment-files";
import { withPosted } from "@/lib/posted-comment";
import { keys } from "@/lib/queries";
import { useAction } from "@/lib/use-action";

type NewComment = { body: string; fileIds: string[] };

const UPLOADS_GONE = "trail no longer has these uploads.";

/** Posting a comment on the item, and the files being added to it: a fresh start per page. */
export function useCommenting(itemKey: string, fileUploads: boolean) {
  const queryClient = useQueryClient();
  const [tray] = useState(() =>
    createTray((file, options) => api.uploadFile(itemKey, file, options)),
  );
  useEffect(() => () => tray.clear(), [tray]);
  const unposted = useSyncExternalStore(tray.subscribe, () =>
    hasUnposted(tray.rows()),
  );
  useBlocker({
    shouldBlockFn: ({ current, next }) =>
      next.pathname !== current.pathname &&
      // signed out: nothing here can be posted any more
      next.pathname !== "/sign-in" &&
      !window.confirm("Leave this page? Your files haven't been posted."),
    disabled: !unposted,
  });

  // a retry of the same comment sends the same key, whatever became of the first try's answer
  const sent = useRef<{ comment: string; key: string } | null>(null);
  const action = useAction(
    // the item's key travels with the write: Query hands a pending write the latest render's options
    async (vars: { itemKey: string; comment: NewComment; key: string }) => {
      try {
        return await api.comment(vars.itemKey, vars.comment, vars.key);
      } catch (error) {
        if (!(error instanceof ApiError) || error.code !== "file_not_postable")
          throw error;
        tray.expire();
        throw new ApiError(error.status, error.code, UPLOADS_GONE);
      }
    },
    (posted, vars) => {
      sent.current = null;
      tray.clear();
      queryClient.setQueryData<WebItemView>(
        keys.issue(vars.itemKey),
        (current) => current && withPosted(current, posted),
      );
    },
  );

  return {
    tray: fileUploads ? tray : null,
    comment: {
      pending: action.pending,
      error: action.error?.message ?? null,
      post: (comment: NewComment) => {
        const text = JSON.stringify(comment);
        if (sent.current?.comment !== text) {
          sent.current = { comment: text, key: crypto.randomUUID() };
        }
        action.run({ itemKey, comment, key: sent.current.key });
      },
    },
  };
}
