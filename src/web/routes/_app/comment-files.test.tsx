import { onlineManager } from "@tanstack/react-query";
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
import { afterEach, describe, expect, test, vi } from "vitest";
import type { EntryView, WebPostedCommentView } from "@/lib/api-types";
import { notFound, renderApp, signedInAs } from "@/test/app";
import { FakeEventSource } from "@/test/event-source";
import {
  commentEntry,
  commentFile,
  issue,
  postedComment,
} from "@/test/fixtures";
import { server } from "@/test/server";

type Sent = { key: string | null; body?: string; fileIds?: string[] };
type Answer = () => Response | undefined | Promise<Response | undefined>;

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
 * name and the first posts, in turn; all others go well. A file's id is its name. Reads of
 * the item answer with `timeline`, which each posted comment joins.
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
  const timeline: EntryView[] = [];
  signedInAs("member", { fileUploads });
  server.use(
    http.get("/api/web/items/TRL-14", () =>
      HttpResponse.json(issue({ timeline })),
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
      const answer = await posts.shift()?.();
      if (answer) return answer;
      const id = `sent-${posted.length}`;
      const entry = commentEntry(id, "2026-11-11T12:00:00.000Z", {
        comment: {
          id: `c-${id}`,
          body: sent.body ?? "",
          sourceAuthor: null,
          files: (sent.fileIds ?? []).map((id) => commentFile(id, { id })),
        },
      });
      timeline.push(entry);
      return HttpResponse.json(
        postedComment(entry) satisfies WebPostedCommentView,
        { status: 201 },
      );
    }),
  );
  const app = renderApp("/products/TRL/14");
  const field = await screen.findByRole("textbox", { name: "Comment" });
  return { ...app, field, uploaded, posted, timeline };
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

/** Goes to another page; not awaited, as a navigation the prompt refuses never settles. */
const leave = (router: ReturnType<typeof renderApp>["router"]) =>
  act(
    async () =>
      void router.navigate({
        to: "/products/$key/$n",
        params: { key: "TRL", n: "nowhere" },
      }),
  );

/**
 * A drag as jsdom can carry it, over `target`; whether the page took it from the browser.
 * With `folders`, the browser says each of `files` is a folder.
 */
function drag(
  kind: "dragStart" | "dragOver" | "drop",
  target: Element,
  types: string[],
  files: File[] = [],
  { folders = false }: { folders?: boolean } = {},
) {
  const event = createEvent[kind](target, {
    dataTransfer: {
      types,
      items: files.map((file) => ({
        kind: "file",
        getAsFile: () => file,
        webkitGetAsEntry: () => ({ isDirectory: folders }),
      })),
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
    await pick(fileOf("a.csv"), fileOf("b.csv"), fileOf("c.csv"));
    await uploadsDone();
    const remove = (name: string) =>
      tray().getByRole("button", { name: `Remove ${name}` });
    // the last has no next one
    await userEvent.click(remove("c.csv"));
    expect(remove("b.csv")).toHaveFocus();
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
  afterEach(() => vi.useRealTimers());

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
    // jsdom has no DragEvent, so an init's `relatedTarget` would be dropped
    const intoChild = createEvent.dragLeave(field);
    Object.defineProperty(intoChild, "relatedTarget", { value: document.body });
    vi.useFakeTimers();
    fireEvent(field, intoChild);
    // past the wait after which a drag that left takes the label
    act(() => vi.advanceTimersByTime(200));
    expect(label()).toBeInTheDocument();
    vi.useRealTimers();
    fireEvent.dragLeave(field);
    await waitFor(() => expect(label()).toBeNull());
  });

  test("a dropped folder is refused and not sent", async () => {
    const { field, uploaded } = await openBox();
    drag("drop", field, ["Files"], [fileOf("photos")], { folders: true });
    expect(
      tray().getByText("Not added: folders can't be added"),
    ).toBeInTheDocument();
    expect(uploaded).toEqual([]);
  });

  test("dragged text is left to the browser", async () => {
    const { field } = await openBox();
    expect(drag("dragOver", field, ["text/plain"])).toBe(false);
    expect(label()).toBeNull();
    expect(drag("drop", field, ["text/plain"])).toBe(false);
  });

  // what Chromium puts on a drag of an image in the page
  const image = ["text/uri-list", "text/html", "Files"];

  test("an image dragged from the page itself is not taken, and the next drag from outside is", async () => {
    const { field } = await openBox();
    drag("dragStart", screen.getByRole("heading", { level: 1 }), image);
    expect(drag("dragOver", field, image)).toBe(true);
    expect(label()).toBeNull();
    expect(drag("drop", field, image, [fileOf("shot.png")])).toBe(true);
    expect(screen.queryByRole("list", { name: "Files to post" })).toBeNull();
    drag("dragOver", field, image);
    expect(label()).toBeInTheDocument();
    drag("drop", field, image, [fileOf("other.png")]);
    expect(
      tray().getByRole("button", { name: "Remove other.png" }),
    ).toBeInTheDocument();
    await uploadsDone();
  });

  test("a drag from the page whose end was never told doesn't stop one from outside", async () => {
    const { field } = await openBox();
    const title = screen.getByRole("heading", { level: 1 });
    drag("dragStart", title, image);
    drag("dragOver", field, ["Files"]);
    expect(label()).toBeInTheDocument();
    fireEvent.pointerMove(field);
    await waitFor(() => expect(label()).toBeNull());
    drag("dragStart", title, image);
    fireEvent.pointerMove(field);
    drag("dragOver", field, image);
    expect(label()).toBeInTheDocument();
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

  test("a paste and a drop while Comment waits add nothing", async () => {
    const slow = held();
    const { field, uploaded } = await openBox({
      uploads: { "slow.mov": [slow.answer] },
    });
    await pick(fileOf("slow.mov"));
    await userEvent.click(button());
    fireEvent.paste(field, {
      clipboardData: { files: [fileOf("pasted.csv")], getData: () => "" },
    });
    // still taken from the browser, which would open the file
    expect(drag("drop", field, ["Files"], [fileOf("dropped.csv")])).toBe(true);
    expect(tray().getAllByRole("listitem")).toHaveLength(1);
    await slow.letGo();
    await noTray();
    expect(uploaded).toEqual(["slow.mov"]);
  });

  test.each([
    ["finishes", undefined],
    ["fails", down],
  ])("focus on an x whose upload %s goes to the text", async (_, answer) => {
    const first = held();
    const second = held(answer);
    const { field } = await openBox({
      uploads: { "a.mov": [first.answer], "b.mov": [second.answer] },
    });
    await pick(fileOf("a.mov"), fileOf("b.mov"));
    await userEvent.click(button());
    await userEvent.click(tray().getByRole("button", { name: "Remove a.mov" }));
    expect(tray().getByRole("button", { name: "Remove b.mov" })).toHaveFocus();
    // the person reads higher up the page, which stays where it is
    vi.stubGlobal("visualViewport", { height: 768, scale: 1, offsetTop: 0 });
    const scroll = vi.spyOn(window, "scrollBy").mockImplementation(() => {});
    await second.letGo();
    await waitFor(() => expect(button()).not.toHaveAttribute("aria-busy"));
    expect(field).toHaveFocus();
    expect(scroll).not.toHaveBeenCalled();
    scroll.mockRestore();
    vi.unstubAllGlobals();
    await first.letGo();
  });

  test("focus that left the x before its upload finished is not moved", async () => {
    const slow = held();
    await openBox({ uploads: { "slow.mov": [slow.answer] } });
    await pick(fileOf("slow.mov"));
    await userEvent.click(button());
    const remove = tray().getByRole("button", { name: "Remove slow.mov" });
    act(() => remove.focus());
    // a press on an empty part of the page
    act(() => remove.blur());
    await slow.letGo();
    await noTray();
    expect(document.body).toHaveFocus();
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
  afterEach(() => onlineManager.setOnline(true));

  test("offline it fails at once, keeping text and files, and the retry carries the same key", async () => {
    const { field, posted } = await openBox({
      posts: [() => HttpResponse.error()],
    });
    await userEvent.type(field, "See this");
    await pick(fileOf("a.csv"));
    await uploadsDone();
    onlineManager.setOnline(false);
    await userEvent.click(button());
    await waitFor(() => expect(button()).not.toHaveAttribute("aria-busy"));
    expect(field).toHaveValue("See this");
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(tray().getAllByRole("listitem")).toHaveLength(1);
    onlineManager.setOnline(true);
    await userEvent.click(button());
    await noTray();
    expect(posted).toHaveLength(2);
    expect(posted[1]).toEqual(posted[0]);
  });

  test.each<[string, Answer]>([
    ["no answer", () => HttpResponse.error()],
    [
      "an answer cut off after its status",
      () => new HttpResponse('{"id":', { status: 201 }),
    ],
  ])(
    "%s: keeps text and files; trying again uploads nothing and carries the same key",
    async (_, answer) => {
      const { field, posted, uploaded } = await openBox({ posts: [answer] });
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
    },
  );

  test("the same words with a file added after a failed post get a new key", async () => {
    const { field, posted } = await openBox({ posts: [down] });
    await userEvent.type(field, "See this");
    await userEvent.click(button());
    await waitFor(() => expect(button()).not.toHaveAttribute("aria-busy"));
    await pick(fileOf("a.csv"));
    await uploadsDone();
    await userEvent.click(button());
    await noTray();
    expect(posted).toEqual([
      { key: expect.any(String), body: "See this" },
      { key: expect.any(String), body: "See this", fileIds: ["a.csv"] },
    ]);
    expect(posted[1]?.key).not.toBe(posted[0]?.key);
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

test("the last post's error is gone while the next one waits, and only an error of a new post shows again", async () => {
  const slow = held(down);
  const { field } = await openBox({
    uploads: { "a.csv": [() => undefined, slow.answer] },
    posts: [refused(422, "file_not_postable", "No such file: a.csv"), down],
  });
  const retry = () => tray().findByRole("button", { name: "Retry a.csv" });
  const oldError = () =>
    screen.queryByText("These uploads can't go on a comment any more.");
  await pick(fileOf("a.csv"));
  await uploadsDone();
  await userEvent.click(button());
  await userEvent.click(await retry());
  expect(oldError()).toBeInTheDocument();
  await userEvent.click(button());
  expect(button()).toHaveAccessibleDescription(
    "Posts when the upload finishes",
  );
  expect(oldError()).toBeNull();
  expect(field).not.toHaveAttribute("aria-invalid");
  await slow.letGo();
  await userEvent.click(await retry());
  expect(oldError()).toBeNull();
  await uploadsDone();
  await userEvent.click(button());
  expect(await screen.findByText("Try again in a minute.")).toBeInTheDocument();
  expect(field).toHaveAttribute("aria-invalid", "true");
});

describe("a read of the item asked before the comment posted", () => {
  const stale = () => HttpResponse.json(issue({ timeline: [] }));
  /** Holds the next read of the item, which finds no comments. */
  function holdRead() {
    const read = held(stale);
    const asked = vi.fn();
    server.use(
      http.get(
        "/api/web/items/TRL-14",
        () => {
          asked();
          return read.answer();
        },
        { once: true },
      ),
    );
    return {
      letGo: read.letGo,
      asked: () => waitFor(() => expect(asked).toHaveBeenCalledTimes(1)),
    };
  }

  test("doesn't take the comment away, and what else changed still arrives", async () => {
    const { field, queryClient, timeline } = await openBox();
    const read = holdRead();
    FakeEventSource.current.workflow();
    await read.asked();
    timeline.push(
      commentEntry("e8", "2026-11-11T11:00:00.000Z", {
        comment: { id: "c8", body: "Meanwhile", sourceAuthor: null },
      }),
    );
    await userEvent.type(field, "See this");
    await userEvent.click(button());
    await waitFor(() => expect(field).toHaveValue(""));
    await read.letGo();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(await screen.findByText("Meanwhile")).toBeInTheDocument();
    expect(screen.getByText("See this")).toBeInTheDocument();
  });

  test("when it is the page's first, the page still loads, with the comment", async () => {
    const post = held();
    const { router, field, queryClient } = await openBox({
      posts: [post.answer],
    });
    const goTo = (n: string) =>
      router.navigate({ to: "/products/$key/$n", params: { key: "TRL", n } });
    await userEvent.type(field, "See this");
    await userEvent.click(button());
    await goTo("nowhere");
    await screen.findByRole("heading", { name: "Page not found" });
    queryClient.removeQueries({ queryKey: ["issue", "TRL-14"] });
    const read = holdRead();
    await goTo("14");
    await read.asked();
    await post.letGo();
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    await read.letGo();
    expect(await screen.findByText("See this")).toBeInTheDocument();
  });
});

test("a second press on Create issue while the dialog fades out files nothing more", async () => {
  // the fade, which this DOM doesn't run
  let faded = () => {};
  const finished = new Promise<void>((done) => {
    faded = done;
  });
  Element.prototype.getAnimations = () =>
    [{ finished, playState: "running" }] as unknown as Animation[];
  const { router } = await openBox();
  let filed = 0;
  server.use(
    http.post("/api/web/issues", () => {
      filed += 1;
      return HttpResponse.json(issue({ key: "TRL-15" }), { status: 201 });
    }),
    http.get("/api/web/items/TRL-15", () =>
      HttpResponse.json(issue({ key: "TRL-15" })),
    ),
  );
  const [newIssue] = screen.getAllByRole("button", { name: "New issue" });
  if (!newIssue) throw new Error("no New issue button");
  await userEvent.click(newIssue);
  const dialog = within(await screen.findByRole("dialog"));
  await userEvent.type(dialog.getByLabelText("Title"), "One");
  const create = dialog.getByRole("button", { name: "Create issue" });
  await userEvent.click(create);
  await waitFor(() =>
    expect(router.state.location.pathname).toBe("/products/TRL/15"),
  );
  expect(create).toBeInTheDocument();
  fireEvent.click(create);
  faded();
  await waitFor(() => expect(create).not.toBeInTheDocument());
  expect(filed).toBe(1);
  Reflect.deleteProperty(Element.prototype, "getAnimations");
});

test("New issue works again after the prompt kept the person on the page", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const { router } = await openBox();
  const filed: unknown[] = [];
  server.use(
    http.post("/api/web/issues", async ({ request }) => {
      filed.push(await request.json());
      return HttpResponse.json(issue({ key: "TRL-15" }), { status: 201 });
    }),
  );
  await pick(fileOf("a.csv"));
  await uploadsDone();
  const file = async (title: string) => {
    const [newIssue] = screen.getAllByRole("button", { name: "New issue" });
    if (!newIssue) throw new Error("no New issue button");
    await userEvent.click(newIssue);
    const dialog = within(await screen.findByRole("dialog"));
    await userEvent.type(dialog.getByLabelText("Title"), title);
    await userEvent.click(dialog.getByRole("button", { name: "Create issue" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
  };
  await file("One");
  await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
  expect(router.state.location.pathname).toBe("/products/TRL/14");
  await file("Two");
  expect(filed).toEqual([
    { product: "TRL", title: "One", description: "" },
    { product: "TRL", title: "Two", description: "" },
  ]);
  confirm.mockRestore();
});

test("files are kept when a read of the item fails, and dropped without a prompt once it is not found", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const { router, queryClient } = await openBox();
  await pick(fileOf("a.csv"));
  await uploadsDone();
  const reread = async (answer: () => Response) => {
    server.use(http.get("/api/web/items/TRL-14", answer));
    FakeEventSource.current.workflow();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  };
  await reread(down);
  expect(tray().getAllByRole("listitem")).toHaveLength(1);
  await leave(router);
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(router.state.location.pathname).toBe("/products/TRL/14");
  await reread(notFound);
  await screen.findByRole("heading", { name: "Page not found" });
  await leave(router);
  await waitFor(() =>
    expect(router.state.location.pathname).toBe("/products/TRL/nowhere"),
  );
  expect(confirm).toHaveBeenCalledTimes(1);
  confirm.mockRestore();
});

test("leaving with files that aren't posted asks first, and with text alone doesn't", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const { router, field } = await openBox();
  await userEvent.type(field, "See this");
  await pick(fileOf("a.csv"));
  await uploadsDone();
  await leave(router);
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(router.state.location.pathname).toBe("/products/TRL/14");
  await userEvent.click(tray().getByRole("button", { name: "Remove a.csv" }));
  await leave(router);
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
