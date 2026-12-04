import { useQuery } from "@tanstack/react-query";
import type { WebWaitingOnYouView } from "@/lib/api-types";
import { isMember, meQuery, waitingOnYouQuery } from "@/lib/queries";

/**
 * What waits on the signed-in viewer, once the first read answers; undefined before it, for a
 * viewer not signed in, who is never asked for it, and when the read fails: a 401 there is the
 * session ending, which `/me` follows (`createQueryClient`).
 */
export function useWaitingOnYou(): WebWaitingOnYouView | undefined {
  // `/me` as the signed-in layout keeps it cached: this mount reads it only when it isn't
  const signedIn =
    useQuery({ ...meQuery, select: isMember, refetchOnMount: false }).data ===
    true;
  return useQuery({ ...waitingOnYouQuery, enabled: signedIn }).data;
}
