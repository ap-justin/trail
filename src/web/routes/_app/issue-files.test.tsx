import {
  act,
  createEvent,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, test, vi } from "vitest";
import type { CommentFileView } from "@/lib/api-types";
import { FROM_LG } from "@/lib/use-media";
import { renderApp, signedInAs } from "@/test/app";
import { commentEntry, commentFile, issue } from "@/test/fixtures";
import { server } from "@/test/server";

/** Opens TRL-14 with a comment for each list of files. */
async function openWith(...comments: CommentFileView[][]) {
  signedInAs("member");
  server.use(
    http.get("/api/web/items/TRL-14", () =>
      HttpResponse.json(
        issue({
          timeline: comments.map((files, n) =>
            commentEntry(`e${n + 1}`, "2026-11-10T10:00:00.000Z", {
              comment: {
                id: `c${n + 1}`,
                body: "",
                sourceAuthor: null,
                files,
              },
            }),
          ),
        }),
      ),
    ),
  );
  const app = renderApp("/products/TRL/14");
  await screen.findAllByRole("list", { name: "Files" });
  return app;
}

describe("an image of a comment, shown large", () => {
  const before = commentFile("before.png");
  const after = commentFile("after.png");
  const csv = commentFile("scans.csv");
  const viewer = (name: string) => screen.findByRole("dialog", { name });
  const closed = () =>
    waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

  test("the arrows go through the comment's images alone, and closing gives focus to the one last shown", async () => {
    const user = userEvent.setup();
    await openWith([before, csv, after], [commentFile("elsewhere.png")]);
    await user.click(screen.getByRole("button", { name: "before.png" }));
    const first = await viewer("before.png");
    expect(within(first).getByText("1 of 2")).toBeInTheDocument();
    expect(within(first).getByRole("button", { name: "Close" })).toHaveFocus();
    // at the first, back does nothing
    await user.keyboard("{ArrowLeft}{ArrowRight}");
    const second = await viewer("after.png");
    expect(within(second).getByText("2 of 2")).toBeInTheDocument();
    expect(
      within(second).getByRole("button", { name: "Next image" }),
    ).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Escape}");
    await closed();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "after.png" })).toHaveFocus(),
    );
  });

  test("Back closes it and stays on the item, however many images were looked at", async () => {
    const user = userEvent.setup();
    const { router } = await openWith([before, after]);
    await user.click(screen.getByRole("button", { name: "before.png" }));
    await viewer("before.png");
    await user.keyboard("{ArrowRight}");
    await viewer("after.png");
    act(() => router.history.back());
    await closed();
    expect(router.state.location.pathname).toBe("/products/TRL/14");
  });

  describe("with the page scrolled down", () => {
    /** Scrolls the page as jsdom can't: `scrollTo` moves `scrollY`, from 800. */
    async function openScrolled() {
      const app = await openWith([before]);
      vi.stubGlobal("scrollY", 800);
      vi.stubGlobal("scrollTo", ({ top }: ScrollToOptions) =>
        vi.stubGlobal("scrollY", top),
      );
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "before.png" }));
      await viewer("before.png");
      return { ...app, user };
    }
    type Opened = Awaited<ReturnType<typeof openScrolled>>;

    test.each<[string, (opened: Opened) => unknown]>([
      [
        "its x",
        ({ user }) => user.click(screen.getByRole("button", { name: "Close" })),
      ],
      ["Escape", ({ user }) => user.keyboard("{Escape}")],
      ["Back", ({ router }) => act(() => router.history.back())],
    ])("closing it by %s leaves the page where it was", async (_, close) => {
      const opened = await openScrolled();
      await close(opened);
      await closed();
      await waitFor(() =>
        expect(
          opened.router.state.resolvedLocation?.state.imageId,
        ).toBeUndefined(),
      );
      expect(window.scrollY).toBe(800);
    });

    test("another page still starts at its top", async () => {
      const { router } = await openScrolled();
      await act(() =>
        router.navigate({
          to: "/products/$key/$n",
          params: { key: "TRL", n: "nowhere" },
        }),
      );
      expect(window.scrollY).toBe(0);
    });
  });

  test("a pinch sizes the image below lg and is left to the browser from lg, also when the window changes while it is open", async () => {
    let wide = false;
    const listeners = new Set<() => void>();
    const media = vi.spyOn(window, "matchMedia").mockImplementation(
      (query) =>
        ({
          matches: wide && query === FROM_LG,
          media: query,
          addEventListener: (_: string, listener: () => void) =>
            listeners.add(listener),
          removeEventListener: (_: string, listener: () => void) =>
            listeners.delete(listener),
        }) as unknown as MediaQueryList,
    );
    const resize = (toWide: boolean) =>
      act(() => {
        wide = toWide;
        for (const listener of [...listeners]) listener();
      });
    /** Two fingers moving apart; whether the page took the move from the browser. */
    const pinch = () => {
      const image = within(screen.getByRole("dialog")).getByRole("img");
      const fingers = (apart: number) => ({
        touches: [
          { clientX: 0, clientY: 0 },
          { clientX: apart, clientY: 0 },
        ],
      });
      fireEvent.touchStart(image, fingers(100));
      const move = createEvent.touchMove(image, fingers(200));
      fireEvent(image, move);
      return move.defaultPrevented;
    };
    const user = userEvent.setup();
    await openWith([before]);
    const viewport = Object.assign(new EventTarget(), { scale: 1 });
    vi.stubGlobal("visualViewport", viewport);
    await user.click(screen.getByRole("button", { name: "before.png" }));
    await viewer("before.png");
    expect(pinch()).toBe(true);
    resize(true);
    expect(pinch()).toBe(false);
    resize(false);
    expect(pinch()).toBe(true);
    // once the page is zoomed, only the browser's own pinch brings Close back into view
    act(() => {
      viewport.scale = 1.4;
      viewport.dispatchEvent(new Event("resize"));
    });
    expect(pinch()).toBe(false);
    vi.unstubAllGlobals();
    media.mockRestore();
  });

  test("a comment's only image has no steps, and one that doesn't load can be tried again", async () => {
    const user = userEvent.setup();
    await openWith([before]);
    await user.click(screen.getByRole("button", { name: "before.png" }));
    const dialog = within(await viewer("before.png"));
    expect(
      dialog.queryByRole("button", { name: "Next image" }),
    ).not.toBeInTheDocument();
    act(() => {
      dialog.getByRole("img").dispatchEvent(new Event("error"));
    });
    expect(dialog.getByRole("alert")).toHaveTextContent(
      "Couldn't load this image",
    );
    expect(
      dialog.getByRole("link", { name: "Download before.png, 21 KB" }),
    ).toBeInTheDocument();
    await user.click(dialog.getByRole("button", { name: "Try again" }));
    expect(dialog.getByRole("img")).toHaveAttribute("src", before.url);
  });
});
