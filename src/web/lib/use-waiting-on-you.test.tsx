import { QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import type { ReactNode } from "react";
import { describe, expect, test } from "vitest";
import type { WebWaitingOnYouView } from "@/lib/api-types";
import { createQueryClient } from "@/lib/queries";
import { useWaitingOnYou } from "@/lib/use-waiting-on-you";
import { signedInAs } from "@/test/app";
import { alpha, trail } from "@/test/fixtures";
import { server } from "@/test/server";

const waiting: WebWaitingOnYouView = {
  total: 1,
  groups: [
    {
      product: trail,
      items: [
        {
          key: "TRL-9",
          title: "Pick the bucket region",
          type: "issue",
          product: trail,
          waitingOn: "Maya",
          ask: "Choose the bucket's region",
          waitingSince: "2026-12-01T09:00:00.000Z",
          choices: null,
          waitingSetBy: alpha,
        },
      ],
    },
  ],
};

/** Answers /waiting-on-you with `answer`, counting the reads. */
function serveWaitingOnYou(answer: () => Response) {
  const reads = { count: 0 };
  server.use(
    http.get("/api/web/waiting-on-you", () => {
      reads.count += 1;
      return answer();
    }),
  );
  return reads;
}

function renderWaitingOnYou() {
  const queryClient = createQueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return { queryClient, ...renderHook(() => useWaitingOnYou(), { wrapper }) };
}

describe("waiting on you", () => {
  test("a member gets the view", async () => {
    signedInAs("member");
    serveWaitingOnYou(() => HttpResponse.json(waiting));
    const { result } = renderWaitingOnYou();
    await waitFor(() => expect(result.current).toEqual(waiting));
  });

  test("a signed-out viewer never asks", async () => {
    signedInAs("anonymous");
    const reads = serveWaitingOnYou(() => HttpResponse.json(waiting));
    const { result, queryClient } = renderWaitingOnYou();
    await waitFor(() => expect(queryClient.getQueryData(["me"])).toBeDefined());
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(reads.count).toBe(0);
    expect(result.current).toBeUndefined();
  });

  test("a 401 is no view, not an error", async () => {
    signedInAs("member");
    const reads = serveWaitingOnYou(() =>
      HttpResponse.json(
        { error: { code: "unauthorized", message: "Sign in" } },
        { status: 401 },
      ),
    );
    const { result, queryClient } = renderWaitingOnYou();
    await waitFor(() => expect(reads.count).toBe(1));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(result.current).toBeUndefined();
  });
});
