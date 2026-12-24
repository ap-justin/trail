import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import type { WebSinceLastVisitView } from "@/lib/api-types";
import { keys, sinceLastVisitQuery } from "@/lib/queries";
import { useAction } from "@/lib/use-action";

/** What the home page hands its New since strip. */
export type SinceLastVisit = {
  /** Undefined until the first read answers, and while it fails. */
  view: WebSinceLastVisitView | undefined;
  markSeen: {
    /** Marks everything `view` was read up to as seen. */
    run: () => void;
    pending: boolean;
    error: Error | null;
    /** The last press went through. */
    done: boolean;
  };
};

/** Whether an ask made at `waitingSince` is one the viewer hasn't marked seen; false until the read answers. */
export const isNewAsk = (
  view: WebSinceLastVisitView | undefined,
  waitingSince: string,
) =>
  view !== undefined &&
  (view.askedAfter === null || waitingSince > view.askedAfter);

export function useSinceLastVisit(): SinceLastVisit {
  const queryClient = useQueryClient();
  const view = useQuery(sinceLastVisitQuery).data;
  const { run, pending, error, vars } = useAction(
    api.markSeen,
    async (next: WebSinceLastVisitView) => {
      // a read asked before the mark landed would put the strip back
      await queryClient.cancelQueries({ queryKey: keys.sinceLastVisit });
      queryClient.setQueryData(sinceLastVisitQuery.queryKey, next);
      // the one cancelled may have been for something newer than the answer
      void queryClient.invalidateQueries({ queryKey: keys.sinceLastVisit });
    },
  );
  return {
    view,
    markSeen: {
      run: () => view && run(view.seq),
      pending,
      error,
      done: vars !== null && !pending && error === null,
    },
  };
}
