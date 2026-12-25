import { useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import type { TagSource } from "@/components/tag-source";
import { api } from "@/lib/api";
import { keys } from "@/lib/queries";

/** A field asks again on each focus; within this it is given what it had. */
const BOTS_FRESH_MS = 30_000;

/**
 * The @ list's bots and items, read from trail. "always": offline a read fails, which the
 * list can say, rather than waiting out of sight for the connection.
 */
export function useApiTagSource(): TagSource {
  const queryClient = useQueryClient();
  return useMemo(
    () => ({
      bots: (itemKey) =>
        queryClient.fetchQuery({
          queryKey: keys.tagBots(itemKey),
          queryFn: () => api.tagBots(itemKey),
          staleTime: BOTS_FRESH_MS,
          networkMode: "always",
        }),
      items: async (itemKey, typed) => {
        const { items } = await queryClient.fetchQuery({
          queryKey: keys.tagItems(itemKey, typed),
          queryFn: () => api.tagItems(itemKey, typed),
          // the list offers its own Try again, so a failure shows at once
          retry: false,
          networkMode: "always",
          gcTime: 0,
        });
        return items;
      },
    }),
    [queryClient],
  );
}
