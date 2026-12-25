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
import type { WebPostedCommentView } from "@/lib/api-types";
import { renderApp, signedInAs } from "@/test/app";
import {
  commentEntry,
  commentFile,
  issue,
  postedComment,
} from "@/test/fixtures";
import { server } from "@/test/server";

type Sent = { key: string | null; body?: string; fileIds?: string[] };
type Answer = () => Response | Promise<Response>;

const refused = (status: number, code: string, message: string) => () =>
  HttpResponse.json({ error: { code, message } }, { status });
const down = refused(503, "storage_down", "Try again in a minute.");

/** Holds an answer until the test lets it go. */
function held(answer?: Answer) {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return {
    letGo: () => act(async () => resolve()),
    answer: async () => {
      await promise;
      return answer?.();
    },
  };
}

/**
 * Opens TRL-14 where files can be added. `uploads` and `posts` answer the first uploads of a
 * name and the first posts, in turn; all others go well. A file's id is its name.
 */
async function openBox({
  uploads = {},
  posts = [],
  fileUploads = true,
}: {
  uploads?: Record<string, (() => unknown)[]>;
  posts?: Answer[];
  fileUploads?: boolean;
} = {}) {
  const uploaded: string[] = [];
  const posted: Sent[] = [];
  signedInAs("member", { fileUploads });
  server.use(
    http.get("/api/web/items/TRL-14", () =>
      HttpResponse.json(issue({ timeline: [] })),
    ),
    http.post("/api/web/items/TRL-14/files", async ({ request }) => {
      const name = new URL(request.url).searchParams.get("name") ?? "";
      uploaded.push(name);
      const answer = await uploads[name]?.shift()?.();
      if (answer instanceof Response) return answer;
      return HttpResponse.json(commentFile(name, { id: name }), {
        status: 201,
      });
    }),
    http.post("/api/web/items/TRL-14/comments", async ({ request }) => {
      const sent = (await request.json()) as Omit<Sent, "key">;
      posted.push({ key: request.headers.get("idempotency-key"), ...sent });
      const answer = posts.shift();
      if (answer) return answer();
      const entry = commentEntry("e9", "2026-11-11T12:00:00.000Z", {
        comment: {
          id: "c9",
          body: sent.body ?? "",
          sourceAuthor: null,
          files: (sent.fileIds ?? []).map((id) => commentFile(id, { id })),
        },
      });
      return HttpResponse.json(
        postedComment(entry) satisfies WebPostedCommentView,
        { status: 201 },
      );
    }),
  );
  const app = renderApp("/products/TRL/14");
  const field = await screen.findByRole("textbox", { name: "Comment" });
  return { ...app, field, uploaded, posted };
}

const fileOf = (name: string, bytes = 5) =>
  new File([new Uint8Array(bytes)], name);
const button = () => screen.getByRole("button", { name: /^Comment/ });
const tray = () => within(screen.getByRole("list", { name: "Files to post" }));
const noTray = () =>
  waitFor(() =>
    expect(
      screen.queryByRole("list", { name: "Files to post" }),
    ).not.toBeInTheDocument(),
  );
const pick = async (...files: File[]) => {
  const picker = document.querySelector<HTMLInputElement>("input[type=file]");
  if (!picker) throw new Error("no file picker");
  await userEvent.upload(picker, files);
};
const uploadsDone = () =>
  waitFor(() =>
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument(),
  );

/** A drag as jsdom can carry it, over `target`; whether the page took it from the browser. */
function drag(
  kind: "dragOver" | "drop",
  target: Element,
  types: string[],
  files: File[] = [],
) {
  const event = createEvent[kind](target, {
    dataTransfer: {
      types,
      items: files.map((file) => ({ kind: "file", getAsFile: () => file })),
    },
  });
  fireEvent(target, event);
  return event.defaultPrevented;
}

describe("adding files to a comment", () => {
  test("files alone make a comment, in the order added", async () => {
    const { posted } = await openBox();
    expect(button()).toHaveAccessibleDescription(
      "Write something or add a file to post it",
    );
    await pick(fileOf("b.csv"), fileOf("a.csv"));
    await uploadsDone();
    await userEvent.click(button());
    expect(
      await within(screen.getByRole("list", { name: "Files" })).findByRole(
        "link",
        { name: /a\.csv/ },
      ),
    ).toBeInTheDocument();
    expect(posted).toEqual([
      { key: expect.any(String), fileIds: ["b.csv", "a.csv"] },
    ]);
    await noTray();
    expect(button()).toHaveAttribute("aria-disabled", "true");
  });

  test("a file that is refused is never sent and is not enough for a comment", async () => {
    const { posted, uploaded } = await openBox();
    await pick(fileOf("empty.csv", 0));
    expect(
      tray().getByText("Not added: the file is empty"),
    ).toBeInTheDocument();
    expect(button()).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(button(), { pointerEventsCheck: 0 });
    expect(uploaded).toEqual([]);
    expect(posted).toEqual([]);
  });

  test("of eleven files picked at once ten are sent and one row names the last", async () => {
    const { uploaded } = await openBox();
    await pick(
      ...Array.from({ length: 11 }, (_, index) => fileOf(`${index + 1}.csv`)),
    );
    expect(
      tray().getByText("Not added, 10 files at most: 11.csv"),
    ).toBeInTheDocument();
    await waitFor(() => expect(uploaded).toHaveLength(10));
    expect(uploaded).not.toContain("11.csv");
  });

  test("pasted files are added, but a paste with text of its own stays a paste of text", async () => {
    const { field } = await openBox();
    const paste = (text: string) =>
      fireEvent.paste(field, {
        clipboardData: { files: [fileOf("shot.png")], getData: () => text },
      });
    // a copied spreadsheet cell comes with a picture of itself
    expect(paste("42")).toBe(true);
    expect(screen.queryByText("shot", { exact: false })).toBeNull();
    // some systems put a copied file's name beside it
    expect(paste("shot.png")).toBe(false);
    expect(
      tray().getByRole("button", { name: "Remove shot.png" }),
    ).toBeInTheDocument();
    await uploadsDone();
  });

  test("removing a file moves focus to the next one, then the one before, then the text", async () => {
    const { field } = await openBox();
    await pick(fileOf("a.csv"), fileOf("b.csv"));
    await uploadsDone();
    const remove = (name: string) =>
      tray().getByRole("button", { name: `Remove ${name}` });
    await userEvent.click(remove("a.csv"));
    expect(remove("b.csv")).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(field).toHaveFocus();
  });

  test("where files aren't set up nothing offers them, and a drop is the browser's", async () => {
    const { field } = await openBox({ fileUploads: false });
    expect(screen.queryByRole("button", { name: "Add files" })).toBeNull();
    expect(button()).toHaveAccessibleDescription("Write something to post it");
    expect(drag("dragOver", field, ["Files"])).toBe(false);
    expect(screen.queryByText("Drop to add to your comment")).toBeNull();
  });
});

describe("dropping files", () => {
  const label = () => screen.queryByText("Drop to add to your comment");

  test("a drop anywhere on the sheet adds the files; one outside it adds nothing and never leaves the page", async () => {
    const { field } = await openBox();
    const title = screen.getByRole("heading", { level: 1 });
    expect(drag("dragOver", title, ["Files"])).toBe(true);
    expect(label()).toBeInTheDocument();
    expect(drag("drop", document.body, ["Files"], [fileOf("out.csv")])).toBe(
      true,
    );
    expect(drag("drop", title, ["Files"], [fileOf("in.csv")])).toBe(true);
    expect(tray().getAllByRole("listitem")).toHaveLength(1);
    expect(
      tray().getByRole("button", { name: "Remove in.csv" }),
    ).toBeInTheDocument();
    expect(field).toHaveFocus();
    await waitFor(() => expect(label()).toBeNull());
    await uploadsDone();
  });

  test("a drag that leaves the window takes the label with it", async () => {
    const { field } = await openBox();
    drag("dragOver", field, ["Files"]);
    fireEvent.dragLeave(field, { relatedTarget: document.body });
    expect(label()).toBeInTheDocument();
    fireEvent.dragLeave(field);
    await waitFor(() => expect(label()).toBeNull());
  });

  test("dragged text is left to the browser", async () => {
    const { field } = await openBox();
    expect(drag("dragOver", field, ["text/plain"])).toBe(false);
    expect(label()).toBeNull();
    expect(drag("drop", field, ["text/plain"])).toBe(false);
  });
});

describe("posting while files upload", () => {
  test("waits for the uploads, then posts once with all of them", async () => {
    const slow = held();
    const { field, posted } = await openBox({
      uploads: { "slow.mov": [slow.answer] },
    });
    await userEvent.type(field, "See this");
    await pick(fileOf("slow.mov"), fileOf("fast.csv"));
    await userEvent.click(button());
    expect(button()).toHaveAccessibleDescription(
      "Posts when the upload finishes",
    );
    // what will be posted stays as it was at the press
    expect(field).toHaveAttribute("readonly");
    expect(screen.queryByRole("button", { name: "Add files" })).toBeNull();
    await userEvent.click(button());
    expect(posted).toEqual([]);
    await slow.letGo();
    await noTray();
    expect(posted).toEqual([
      {
        key: expect.any(String),
        body: "See this",
        fileIds: ["slow.mov", "fast.csv"],
      },
    ]);
    expect(field).toHaveValue("");
  });

  test("an upload that fails meanwhile stops the post; text and files stay and Retry gets it through", async () => {
    const slow = held(down);
    const { field, posted, uploaded } = await openBox({
      uploads: { "slow.mov": [slow.answer] },
    });
    await userEvent.type(field, "See this");
    await pick(fileOf("fast.csv"), fileOf("slow.mov"));
    await userEvent.click(button());
    await slow.letGo();
    const retry = await tray().findByRole("button", { name: "Retry slow.mov" });
    expect(posted).toEqual([]);
    expect(field).toHaveValue("See this");
    expect(field).not.toHaveAttribute("readonly");
    expect(button()).toHaveAccessibleDescription(
      "Retry or remove the failed file to post it",
    );
    await userEvent.click(retry);
    await uploadsDone();
    await userEvent.click(button());
    await noTray();
    expect(uploaded).toEqual(["fast.csv", "slow.mov", "slow.mov"]);
    expect(posted).toHaveLength(1);
    expect(posted[0]?.fileIds).toEqual(["fast.csv", "slow.mov"]);
  });

  test("taking out the last file that uploads posts without it", async () => {
    const slow = held();
    const { field, posted } = await openBox({
      uploads: { "slow.mov": [slow.answer] },
    });
    await userEvent.type(field, "See this");
    await pick(fileOf("fast.csv"), fileOf("slow.mov"));
    await waitFor(() =>
      expect(screen.getAllByRole("progressbar")).toHaveLength(1),
    );
    await userEvent.click(button());
    expect(
      tray().queryByRole("button", { name: "Remove fast.csv" }),
    ).toBeNull();
    await userEvent.click(
      tray().getByRole("button", { name: "Remove slow.mov" }),
    );
    await noTray();
    expect(posted).toEqual([
      { key: expect.any(String), body: "See this", fileIds: ["fast.csv"] },
    ]);
    await slow.letGo();
  });

  test("taking out the only file of a comment without text posts nothing", async () => {
    const slow = held();
    const { posted } = await openBox({
      uploads: { "slow.mov": [slow.answer] },
    });
    await pick(fileOf("slow.mov"));
    await userEvent.click(button());
    await userEvent.click(
      tray().getByRole("button", { name: "Remove slow.mov" }),
    );
    await noTray();
    expect(button()).toHaveAccessibleDescription(
      "Write something or add a file to post it",
    );
    expect(posted).toEqual([]);
    await slow.letGo();
  });
});

describe("a post that fails", () => {
  test("keeps text and files; trying again uploads nothing and carries the same key", async () => {
    const { field, posted, uploaded } = await openBox({
      posts: [() => HttpResponse.error()],
    });
    await userEvent.type(field, "See this");
    await pick(fileOf("a.csv"));
    await uploadsDone();
    await userEvent.click(button());
    await waitFor(() => expect(button()).not.toHaveAttribute("aria-busy"));
    expect(field).toHaveValue("See this");
    expect(tray().getAllByRole("listitem")).toHaveLength(1);
    await userEvent.click(button());
    await noTray();
    expect(uploaded).toEqual(["a.csv"]);
    expect(posted).toHaveLength(2);
    expect(posted[1]).toEqual(posted[0]);
  });

  test("another comment, or the same words posted again, gets a key of its own", async () => {
    const { field, posted } = await openBox({ posts: [down] });
    const send = async (count: number) => {
      await userEvent.click(button());
      await waitFor(() => expect(posted).toHaveLength(count));
      await waitFor(() => expect(button()).not.toHaveAttribute("aria-busy"));
    };
    await userEvent.type(field, "One");
    await send(1);
    await userEvent.type(field, " two");
    await send(2);
    await userEvent.type(field, "One two");
    await send(3);
    expect(new Set(posted.map(({ key }) => key)).size).toBe(3);
  });

  test("uploads the server no longer has can be sent again", async () => {
    const { posted, uploaded } = await openBox({
      posts: [refused(422, "file_not_postable", "No such file: a.csv")],
    });
    await pick(fileOf("a.csv"));
    await uploadsDone();
    await userEvent.click(button());
    await userEvent.click(
      await tray().findByRole("button", { name: "Retry a.csv" }),
    );
    await uploadsDone();
    await userEvent.click(button());
    await noTray();
    expect(uploaded).toEqual(["a.csv", "a.csv"]);
    expect(posted).toHaveLength(2);
  });
});

test("leaving with files that aren't posted asks first, and with text alone doesn't", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const { router, field } = await openBox();
  await userEvent.type(field, "See this");
  await pick(fileOf("a.csv"));
  await uploadsDone();
  const leave = () =>
    act(
      async () =>
        void router.navigate({
          to: "/products/$key/$n",
          params: { key: "TRL", n: "nowhere" },
        }),
    );
  await leave();
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(router.state.location.pathname).toBe("/products/TRL/14");
  await userEvent.click(tray().getByRole("button", { name: "Remove a.csv" }));
  await leave();
  await waitFor(() =>
    expect(router.state.location.pathname).toBe("/products/TRL/nowhere"),
  );
  expect(confirm).toHaveBeenCalledTimes(1);
  confirm.mockRestore();
});

test("a screen reader hears files added, uploaded, waited for and posted", async () => {
  const slow = held();
  await openBox({ uploads: { "slow.mov": [slow.answer] } });
  const heard = (text: string) =>
    waitFor(() =>
      expect(
        screen.getByText((_, element) =>
          Boolean(
            element?.matches("[aria-live=polite]") &&
              element.textContent?.includes(text),
          ),
        ),
      ).toBeInTheDocument(),
    );
  await pick(fileOf("slow.mov"));
  await heard("1 file added");
  await userEvent.click(button());
  await heard("Posts when the upload finishes");
  await slow.letGo();
  await heard("slow.mov uploaded");
  await heard("Comment posted");
});
