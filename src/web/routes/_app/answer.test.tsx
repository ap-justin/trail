import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, onTestFinished, test } from "vitest";
import type {
  WebItemView,
  WebMentionsView,
  WebWaitingOnYouView,
} from "@/lib/api-types";
import {
  renderApp,
  serveFeed,
  serveInProgress,
  serveTags,
  serveWaitingOnYou,
  signedInAs,
} from "@/test/app";
import { FakeEventSource } from "@/test/event-source";
import {
  alpha,
  commentEntry,
  issue,
  maya,
  postedComment,
  trail,
} from "@/test/fixtures";
import { server } from "@/test/server";

const since = "2026-11-10T09:00:00.000Z";
const later = "2026-11-11T09:00:00.000Z";
const latest = "2026-11-12T09:00:00.000Z";
type WaitingItem = WebWaitingOnYouView["groups"][number]["items"][number];

const waiting = (
  key: string,
  overrides: Partial<WaitingItem> = {},
): WaitingItem => ({
  key,
  title: `Title of ${key}`,
  type: "todo",
  product: trail,
  waitingOn: "Maya",
  ask: `The ask on ${key}`,
  waitingSince: since,
  choices: ["Ship it", "Hold"],
  waitingSetBy: alpha,
  ...overrides,
});

const viewOf = (...items: WaitingItem[]): WebWaitingOnYouView => ({
  total: items.length,
  groups: items.length > 0 ? [{ product: trail, items }] : [],
});

const refusal = (status: number, code: string, message: string) =>
  HttpResponse.json({ error: { code, message } }, { status });

/** Replies to /answer on any item with `reply`, recording what was sent. */
function serveAnswer(reply: () => Response | Promise<Response>) {
  const sent: { key: string; body: unknown }[] = [];
  server.use(
    http.post("/api/web/items/:key/answer", async ({ params, request }) => {
      sent.push({ key: String(params.key), body: await request.json() });
      return reply();
    }),
  );
  return sent;
}

const posted = (body: string, mentions: Partial<WebMentionsView> = {}) =>
  HttpResponse.json(
    postedComment(
      commentEntry("answer", new Date().toISOString(), {
        actor: maya,
        comment: { id: "c-answer", body, sourceAuthor: null },
      }),
      mentions,
    ),
    { status: 201 },
  );

/** Leaves every later read of `path` unanswered until the test is over. */
function holdReads(path: string) {
  const over = new Promise<void>((resolve) => {
    onTestFinished(() => resolve());
  });
  server.use(
    http.get(path, async () => {
      await over;
      return HttpResponse.error();
    }),
  );
}

/** The home page with `items` waiting, once they are on screen. */
async function openHome(...items: WaitingItem[]) {
  signedInAs("member");
  serveFeed([]);
  serveInProgress();
  serveWaitingOnYou(viewOf(...items));
  renderApp("/");
  await screen.findByRole("region", { name: /^Waiting on you/ });
  return userEvent.setup();
}

const answersTo = (key: string) =>
  within(screen.getByRole("group", { name: `Answer ${key}` }));
const row = (key: string) =>
  document.querySelector<HTMLElement>(`[data-item-key="${key}"]`);
/** The strip's own status line; the feed under it has another. */
const outcome = (text: string) =>
  screen
    .getAllByRole("status")
    .find((status) => status.textContent?.includes(text));

/** Presses the button that opens and closes `key`'s text box. */
const pressAnswer = (user: UserEvent, key: string) =>
  user.click(answersTo(key).getByRole("button", { name: `Answer ${key}` }));
/** Opens `key`'s text box and types `text` in it, unsent. */
async function write(user: UserEvent, key: string, text: string) {
  await pressAnswer(user, key);
  await user.keyboard(text);
}
const sendWritten = (user: UserEvent, key: string) =>
  user.click(answersTo(key).getByRole("button", { name: "Send" }));

/** Where a person writing an answer can be when its ask ends, and whether focus is still theirs to lose. */
const whereabouts = [
  { where: "in the box", go: async () => {}, follows: true },
  {
    where: "in another window, the box still focused here",
    go: async () => {
      fireEvent.blur(document.activeElement as HTMLElement);
    },
    follows: true,
  },
  {
    where: "off the box, on nothing",
    go: (user: UserEvent) => user.click(document.body),
    follows: false,
  },
];

/** The stream tells home its waiting items changed, to `items`. */
function streamBrings(...items: WaitingItem[]) {
  serveWaitingOnYou(viewOf(...items));
  FakeEventSource.current.waiting(JSON.stringify({ productKey: "TRL" }));
}

const changed = () =>
  refusal(
    409,
    "ask_changed",
    "This ask has changed. Read the new one, then answer.",
  );
const ended = () =>
  refusal(409, "ask_changed", "This ask was already answered or withdrawn.");

describe("answering from home", () => {
  test("one click on a choice sends it, takes the row away and moves on to the next", async () => {
    const user = await openHome(waiting("TRL-1"), waiting("TRL-2"));
    const sent = serveAnswer(() => {
      serveWaitingOnYou(viewOf(waiting("TRL-2")));
      return posted("Ship it");
    });
    await user.click(
      answersTo("TRL-1").getByRole("button", { name: "Ship it" }),
    );
    await waitFor(() => expect(row("TRL-1")).toBeNull());
    expect(sent).toEqual([
      { key: "TRL-1", body: { waitingSince: since, choice: "Ship it" } },
    ]);
    expect(outcome("Answered TRL-1: Ship it")).toBeDefined();
    await waitFor(() => expect(row("TRL-2")).toHaveFocus());
  });

  test("the last answer leaves only the word that it posted, with focus on it", async () => {
    const user = await openHome(waiting("TRL-1"));
    serveAnswer(() => {
      serveWaitingOnYou();
      return posted("Hold");
    });
    await user.click(answersTo("TRL-1").getByRole("button", { name: "Hold" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("region", { name: /^Waiting on you/ }),
      ).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(outcome("Answered TRL-1: Hold")).toHaveFocus());
  });

  test("an @ in an answer lists what its item can tag; Escape closes the list and leaves the box", async () => {
    const user = await openHome(waiting("TRL-1", { choices: null }));
    serveTags({ bots: [alpha] });
    await user.click(
      answersTo("TRL-1").getByRole("button", { name: "Answer TRL-1" }),
    );
    const box = answersTo("TRL-1").getByRole("textbox", {
      name: "Your answer to TRL-1",
    });
    await user.type(box, "Ask @al");
    expect(
      await screen.findByRole("option", { name: "Alpha, bot" }),
    ).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(box).toHaveFocus();
    expect(box).toHaveValue("Ask @al");
  });

  test("a written answer goes out by keyboard alone", async () => {
    const user = await openHome(waiting("TRL-1", { choices: null }));
    const sent = serveAnswer(() => {
      serveWaitingOnYou();
      return posted("Friday, after the demo");
    });
    const open = answersTo("TRL-1").getByRole("button", {
      name: "Answer TRL-1",
    });
    open.focus();
    await user.keyboard("{Enter}");
    const box = answersTo("TRL-1").getByRole("textbox", {
      name: "Your answer to TRL-1",
    });
    expect(box).toHaveFocus();
    await user.keyboard("Friday, after the demo");
    await user.tab();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(outcome("Answered TRL-1")).toBeDefined());
    expect(sent).toEqual([
      {
        key: "TRL-1",
        body: { waitingSince: since, body: "Friday, after the demo" },
      },
    ]);
  });

  test("a second click while the first is on its way sends nothing", async () => {
    const user = await openHome(waiting("TRL-1"));
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sent = serveAnswer(async () => {
      await held;
      serveWaitingOnYou();
      return posted("Ship it");
    });
    const ship = answersTo("TRL-1").getByRole("button", { name: "Ship it" });
    await user.dblClick(ship);
    expect(ship).toHaveAttribute("aria-busy", "true");
    expect(
      answersTo("TRL-1").getByRole("button", { name: "Hold" }),
    ).toHaveAttribute("aria-disabled", "true");
    release();
    await waitFor(() => expect(row("TRL-1")).toBeNull());
    expect(sent).toHaveLength(1);
  });

  test("an ask that changed is refused beside the new one, and the typed text stays", async () => {
    const user = await openHome(waiting("TRL-1"));
    serveAnswer(() => {
      serveWaitingOnYou(
        viewOf(
          waiting("TRL-1", {
            ask: "Which day suits?",
            waitingSince: "2026-11-11T09:00:00.000Z",
            choices: ["Monday", "Friday"],
          }),
        ),
      );
      return refusal(
        409,
        "ask_changed",
        "This ask has changed. Read the new one, then answer.",
      );
    });
    await user.click(
      answersTo("TRL-1").getByRole("button", { name: "Answer TRL-1" }),
    );
    await user.keyboard("Yes, go");
    await user.click(answersTo("TRL-1").getByRole("button", { name: "Send" }));
    expect(await answersTo("TRL-1").findByRole("alert")).toHaveTextContent(
      "This ask has changed. Read the new one, then answer.",
    );
    expect(await screen.findByText("Which day suits?")).toBeInTheDocument();
    expect(
      answersTo("TRL-1").getByRole("button", { name: "Friday" }),
    ).toBeInTheDocument();
    const box = answersTo("TRL-1").getByRole("textbox");
    expect(box).toHaveValue("Yes, go");
    expect(box).toHaveFocus();
  });

  test("an ask that ended first leaves, saying so with the text that was typed", async () => {
    const user = await openHome(waiting("TRL-1"), waiting("TRL-2"));
    serveAnswer(() => {
      serveWaitingOnYou(viewOf(waiting("TRL-2")));
      return refusal(
        409,
        "ask_changed",
        "This ask was already answered or withdrawn.",
      );
    });
    await user.click(
      answersTo("TRL-1").getByRole("button", { name: "Answer TRL-1" }),
    );
    await user.keyboard("Yes, go");
    await user.click(answersTo("TRL-1").getByRole("button", { name: "Send" }));
    await waitFor(() => expect(row("TRL-1")).toBeNull());
    const notice = await waitFor(() => {
      const found = outcome("TRL-1 is no longer waiting on you.");
      expect(found).toBeDefined();
      return found as HTMLElement;
    });
    expect(notice).toHaveTextContent(
      "TRL-1 is no longer waiting on you. Your answer wasn't posted.You wrote: Yes, go",
    );
    await waitFor(() => expect(notice).toHaveFocus());
  });

  test("an answer that never reached trail keeps the row and the text to send again", async () => {
    const user = await openHome(waiting("TRL-1"));
    serveAnswer(() => HttpResponse.error());
    await user.click(
      answersTo("TRL-1").getByRole("button", { name: "Answer TRL-1" }),
    );
    await user.keyboard("Yes, go");
    await user.click(answersTo("TRL-1").getByRole("button", { name: "Send" }));
    expect(await answersTo("TRL-1").findByRole("alert")).toHaveTextContent(
      "Couldn't reach trail. Check your connection, then try again.",
    );
    expect(answersTo("TRL-1").getByRole("textbox")).toHaveValue("Yes, go");
    const sent = serveAnswer(() => posted("Yes, go"));
    await user.click(answersTo("TRL-1").getByRole("button", { name: "Send" }));
    await waitFor(() => expect(sent).toHaveLength(1));
  });

  test("focus still moves on when the stream takes the row away before the response comes back", async () => {
    const user = await openHome(waiting("TRL-1"), waiting("TRL-2"));
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sent = serveAnswer(async () => {
      await held;
      return posted("Ship it");
    });
    await user.click(
      answersTo("TRL-1").getByRole("button", { name: "Ship it" }),
    );
    await waitFor(() => expect(sent).toHaveLength(1));
    streamBrings(waiting("TRL-2"));
    await waitFor(() => expect(row("TRL-1")).toBeNull());
    release();
    await waitFor(() => expect(row("TRL-2")).toHaveFocus());
  });

  test("a written answer goes to the ask it was begun against, then to the one that replaced it", async () => {
    const user = await openHome(waiting("TRL-1"));
    await write(user, "TRL-1", "Yes, go");
    const replaced = waiting("TRL-1", {
      ask: "Which day suits?",
      waitingSince: later,
    });
    streamBrings(replaced);
    await screen.findByText("Which day suits?");
    await user.keyboard(" ahead");
    const sent = serveAnswer(changed);
    await sendWritten(user, "TRL-1");
    await answersTo("TRL-1").findByRole("alert");
    await sendWritten(user, "TRL-1");
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent.map((s) => s.body)).toEqual([
      { waitingSince: since, body: "Yes, go ahead" },
      { waitingSince: later, body: "Yes, go ahead" },
    ]);
  });

  test("a refused answer sent again never goes to an ask that came after the refusal", async () => {
    const user = await openHome(waiting("TRL-1"));
    const second = waiting("TRL-1", {
      ask: "Which day suits?",
      waitingSince: later,
    });
    const third = waiting("TRL-1", {
      ask: "Delete the old invites?",
      waitingSince: latest,
    });
    await write(user, "TRL-1", "Yes, go");
    const sent = serveAnswer(changed);
    serveWaitingOnYou(viewOf(second));
    await sendWritten(user, "TRL-1");
    await answersTo("TRL-1").findByRole("alert");
    streamBrings(third);
    await screen.findByText("Delete the old invites?");
    await sendWritten(user, "TRL-1");
    await answersTo("TRL-1").findByRole("alert");
    await sendWritten(user, "TRL-1");
    await waitFor(() => expect(sent).toHaveLength(3));
    expect(sent.map((s) => s.body)).toEqual([
      { waitingSince: since, body: "Yes, go" },
      { waitingSince: later, body: "Yes, go" },
      { waitingSince: latest, body: "Yes, go" },
    ]);
  });

  test("a row being answered stays, past the cap, when the list folds and when asks arrive above it", async () => {
    const items = [1, 2, 3, 4, 5, 6, 7].map((n) => waiting(`TRL-${n}`));
    const user = await openHome(...items);
    await user.click(screen.getByRole("button", { name: "Show 2 more" }));
    await write(user, "TRL-6", "Yes, go");
    await user.click(screen.getByRole("button", { name: "Show fewer" }));
    expect(row("TRL-7")).toBeNull();
    expect(answersTo("TRL-6").getByRole("textbox")).toHaveValue("Yes, go");
    expect(
      screen.getByRole("button", { name: "Show 1 more" }),
    ).toBeInTheDocument();
    streamBrings(waiting("TRL-8"), ...items);
    await screen.findByRole("button", { name: "Show 2 more" });
    expect(answersTo("TRL-6").getByRole("textbox")).toHaveValue("Yes, go");
  });

  test("closing the box on a row past the cap keeps the row, focus and typed text", async () => {
    const user = await openHome(
      ...[1, 2, 3, 4, 5, 6, 7].map((n) => waiting(`TRL-${n}`)),
    );
    await user.click(screen.getByRole("button", { name: "Show 2 more" }));
    await write(user, "TRL-6", "Yes, go");
    await user.click(screen.getByRole("button", { name: "Show fewer" }));
    await pressAnswer(user, "TRL-6");
    expect(
      answersTo("TRL-6").getByRole("button", { name: "Answer TRL-6" }),
    ).toHaveFocus();
    expect(answersTo("TRL-6").queryByRole("textbox")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Show 1 more" }));
    await user.click(screen.getByRole("button", { name: "Show fewer" }));
    expect(row("TRL-7")).toBeNull();
    await pressAnswer(user, "TRL-6");
    expect(answersTo("TRL-6").getByRole("textbox")).toHaveValue("Yes, go");
  });

  test("a row past the cap whose box was closed empty stays until the list is next folded", async () => {
    const user = await openHome(
      ...[1, 2, 3, 4, 5, 6, 7].map((n) => waiting(`TRL-${n}`)),
    );
    await user.click(screen.getByRole("button", { name: "Show 2 more" }));
    await pressAnswer(user, "TRL-6");
    await user.click(screen.getByRole("button", { name: "Show fewer" }));
    await pressAnswer(user, "TRL-6");
    expect(
      answersTo("TRL-6").getByRole("button", { name: "Answer TRL-6" }),
    ).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Show 1 more" }));
    await user.click(screen.getByRole("button", { name: "Show fewer" }));
    expect(row("TRL-6")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Show 2 more" }),
    ).toBeInTheDocument();
  });

  test("opening then closing the box on the only row past the cap leaves the list able to fold", async () => {
    const user = await openHome(
      ...[1, 2, 3, 4, 5, 6].map((n) => waiting(`TRL-${n}`)),
    );
    await user.click(screen.getByRole("button", { name: "Show 1 more" }));
    await pressAnswer(user, "TRL-6");
    await pressAnswer(user, "TRL-6");
    await user.click(screen.getByRole("button", { name: "Show fewer" }));
    expect(row("TRL-6")).toBeNull();
  });

  test("Send on an empty box sends nothing and goes back to the box", async () => {
    const user = await openHome(waiting("TRL-1"));
    const sent = serveAnswer(() => {
      serveWaitingOnYou();
      return posted("Friday");
    });
    await pressAnswer(user, "TRL-1");
    await user.tab();
    expect(
      answersTo("TRL-1").getByRole("button", { name: "Send" }),
    ).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(answersTo("TRL-1").getByRole("textbox")).toHaveFocus();
    await user.keyboard("Friday");
    await sendWritten(user, "TRL-1");
    await waitFor(() => expect(outcome("Answered TRL-1")).toBeDefined());
    expect(sent.map((s) => s.body)).toEqual([
      { waitingSince: since, body: "Friday" },
    ]);
  });

  test.each(whereabouts)(
    "an ask that ends under an unsent answer moves focus to the notice only if the box still had it: $where",
    async ({ go, follows }) => {
      const user = await openHome(waiting("TRL-1"), waiting("TRL-2"));
      await write(user, "TRL-1", "Yes, go");
      await go(user);
      streamBrings(waiting("TRL-2"));
      await waitFor(() => expect(outcome("You wrote: Yes, go")).toBeDefined());
      expect(row("TRL-1")).toBeNull();
      expect(document.activeElement).toBe(
        follows ? outcome("You wrote: Yes, go") : document.body,
      );
    },
  );

  test("an ask that ends leaves focus on the row the person moved to", async () => {
    const user = await openHome(waiting("TRL-1"), waiting("TRL-2"));
    await write(user, "TRL-1", "Yes, go");
    await write(user, "TRL-2", "Friday");
    streamBrings(waiting("TRL-2"));
    await waitFor(() => expect(outcome("You wrote: Yes, go")).toBeDefined());
    expect(answersTo("TRL-2").getByRole("textbox")).toHaveFocus();
  });

  test("a refusal still shows when the new ask sorts past the cap, with nothing left to unfold", async () => {
    const others = [2, 3, 4, 5, 6].map((n) => waiting(`TRL-${n}`));
    const user = await openHome(waiting("TRL-1"), ...others);
    serveAnswer(() => {
      serveWaitingOnYou(
        viewOf(...others, waiting("TRL-1", { waitingSince: later })),
      );
      return changed();
    });
    await user.click(
      answersTo("TRL-1").getByRole("button", { name: "Ship it" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This ask has changed.",
    );
    expect(row("TRL-1")).toContainElement(screen.getByRole("alert"));
    expect(
      screen.queryByRole("button", { name: /^Show \d+ more$/ }),
    ).not.toBeInTheDocument();
  });

  test("an unsent answer is kept in words when its ask ends, and back in its box when asked again", async () => {
    const user = await openHome(waiting("TRL-1"), waiting("TRL-2"));
    await write(user, "TRL-1", "Yes, go");
    streamBrings(waiting("TRL-2"));
    await waitFor(() =>
      expect(outcome("TRL-1 is no longer waiting on you.")).toHaveTextContent(
        /^TRL-1 is no longer waiting on you\.\s*You wrote: Yes, go$/,
      ),
    );
    streamBrings(waiting("TRL-2"), waiting("TRL-1", { waitingSince: later }));
    await waitFor(() => expect(row("TRL-1")).not.toBeNull());
    expect(answersTo("TRL-1").getByRole("textbox")).toHaveValue("Yes, go");
    expect(outcome("TRL-1 is no longer waiting on you.")).toBeUndefined();
  });

  test("an unsent answer outlives the list being dropped and read again", async () => {
    const user = await openHome(waiting("TRL-1"));
    await write(user, "TRL-1", "Yes, go");
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.get("/api/web/waiting-on-you", async () => {
        await held;
        return HttpResponse.json(viewOf(waiting("TRL-1")));
      }),
    );
    act(() => {
      FakeEventSource.current.dispatchEvent(
        new MessageEvent("access", { data: "{}" }),
      );
    });
    await waitFor(() => expect(row("TRL-1")).toBeNull());
    expect(screen.queryByText(/no longer waiting/)).not.toBeInTheDocument();
    release();
    await waitFor(() => expect(row("TRL-1")).not.toBeNull());
    expect(answersTo("TRL-1").getByRole("textbox")).toHaveValue("Yes, go");
  });

  test("a failed answer's error leaves with the ask it was about", async () => {
    const user = await openHome(waiting("TRL-1"));
    serveAnswer(() => HttpResponse.error());
    await user.click(
      answersTo("TRL-1").getByRole("button", { name: "Ship it" }),
    );
    await answersTo("TRL-1").findByRole("alert");
    streamBrings(
      waiting("TRL-1", { ask: "Which day suits?", waitingSince: later }),
    );
    await screen.findByText("Which day suits?");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  test("a new ask on an answered item clears the word on the last answer, so the next is said again", async () => {
    const user = await openHome(waiting("TRL-1"));
    serveAnswer(() => {
      serveWaitingOnYou();
      return posted("Yes, go");
    });
    await write(user, "TRL-1", "Yes, go");
    await sendWritten(user, "TRL-1");
    await waitFor(() => expect(outcome("Answered TRL-1")).toBeDefined());
    streamBrings(waiting("TRL-1", { waitingSince: later }));
    await waitFor(() => expect(row("TRL-1")).not.toBeNull());
    expect(outcome("Answered TRL-1")).toBeUndefined();
    await write(user, "TRL-1", "Friday");
    await sendWritten(user, "TRL-1");
    await waitFor(() => expect(outcome("Answered TRL-1")).toBeDefined());
  });

  test("text begun on a new ask that then ends replaces the word on the answer before it", async () => {
    const user = await openHome(waiting("TRL-1"));
    serveAnswer(() => {
      serveWaitingOnYou();
      return posted("Hold");
    });
    await user.click(answersTo("TRL-1").getByRole("button", { name: "Hold" }));
    await waitFor(() => expect(outcome("Answered TRL-1")).toBeDefined());
    streamBrings(waiting("TRL-1", { waitingSince: later }));
    await waitFor(() => expect(row("TRL-1")).not.toBeNull());
    await write(user, "TRL-1", "Friday");
    streamBrings();
    await waitFor(() => expect(outcome("You wrote: Friday")).toBeDefined());
    expect(outcome("Answered TRL-1")).toBeUndefined();
  });

  test("answering another item keeps the words of a refused one", async () => {
    const user = await openHome(waiting("TRL-1"), waiting("TRL-2"));
    serveAnswer(() => {
      serveWaitingOnYou(viewOf(waiting("TRL-2")));
      return ended();
    });
    await write(user, "TRL-1", "Yes, go");
    await sendWritten(user, "TRL-1");
    await waitFor(() => expect(outcome("You wrote: Yes, go")).toBeDefined());
    serveAnswer(() => {
      serveWaitingOnYou();
      return posted("Hold");
    });
    await user.click(answersTo("TRL-2").getByRole("button", { name: "Hold" }));
    await waitFor(() => expect(outcome("Answered TRL-2: Hold")).toBeDefined());
    expect(outcome("You wrote: Yes, go")).toHaveTextContent(
      "TRL-1 is no longer waiting on you. Your answer wasn't posted.",
    );
  });

  test("an answer with no response isn't called unposted when its ask then ends", async () => {
    const user = await openHome(waiting("TRL-1"), waiting("TRL-2"));
    serveAnswer(() => HttpResponse.error());
    await write(user, "TRL-1", "Yes, go");
    await sendWritten(user, "TRL-1");
    await answersTo("TRL-1").findByRole("alert");
    streamBrings(waiting("TRL-2"));
    await waitFor(() => expect(outcome("You wrote: Yes, go")).toBeDefined());
    expect(outcome("You wrote: Yes, go")).not.toHaveTextContent(
      "wasn't posted",
    );
  });

  test("an answer trail failed on isn't called unposted when its ask then ends", async () => {
    const user = await openHome(waiting("TRL-1"), waiting("TRL-2"));
    serveAnswer(() => refusal(500, "internal", "Something went wrong."));
    await write(user, "TRL-1", "Yes, go");
    await sendWritten(user, "TRL-1");
    await answersTo("TRL-1").findByRole("alert");
    streamBrings(waiting("TRL-2"));
    await waitFor(() => expect(outcome("You wrote: Yes, go")).toBeDefined());
    expect(outcome("You wrote: Yes, go")).not.toHaveTextContent(
      "wasn't posted",
    );
  });

  test("a posted answer takes its row away before the list is read again", async () => {
    const user = await openHome(waiting("TRL-1"), waiting("TRL-2"));
    serveAnswer(() => {
      holdReads("/api/web/waiting-on-you");
      return posted("Ship it");
    });
    await user.click(
      answersTo("TRL-1").getByRole("button", { name: "Ship it" }),
    );
    await waitFor(() =>
      expect(outcome("Answered TRL-1: Ship it")).toBeDefined(),
    );
    expect(row("TRL-1")).toBeNull();
    expect(row("TRL-2")).not.toBeNull();
  });
});

describe("answering on the item page", () => {
  const asking = (overrides: Partial<WebItemView> = {}) =>
    issue({
      waitingOn: "Maya",
      ask: "Ship the invite flow?",
      waitingSince: since,
      waitingSetBy: alpha,
      choices: ["Ship it", "Hold"],
      waitingOnYou: true,
      ...overrides,
    });
  const serveItem = (item: WebItemView) =>
    server.use(
      http.get("/api/web/items/TRL-14", () => HttpResponse.json(item)),
    );

  test("a choice ends the wait and joins the timeline as a comment", async () => {
    signedInAs("member");
    serveItem(asking());
    renderApp("/products/TRL/14");
    const user = userEvent.setup();
    const callout = await screen.findByRole("region", {
      name: "Waiting on Maya",
    });
    const sent = serveAnswer(() => {
      const base = issue();
      serveItem({
        ...base,
        timeline: [
          ...base.timeline,
          commentEntry("answer", new Date().toISOString(), {
            actor: maya,
            comment: { id: "c-answer", body: "Hold", sourceAuthor: null },
          }),
        ],
      });
      return posted("Hold");
    });
    await user.click(within(callout).getByRole("button", { name: "Hold" }));
    await waitFor(() => expect(callout).not.toBeInTheDocument());
    expect(sent).toEqual([
      { key: "TRL-14", body: { waitingSince: since, choice: "Hold" } },
    ]);
    expect(screen.getAllByText("Hold")).toHaveLength(1);
    await waitFor(() => expect(outcome("Answered TRL-14: Hold")).toHaveFocus());
  });

  test("a posted answer ends the wait and joins the timeline before the item is read again", async () => {
    signedInAs("member");
    serveItem(asking());
    renderApp("/products/TRL/14");
    const user = userEvent.setup();
    const callout = await screen.findByRole("region", {
      name: "Waiting on Maya",
    });
    serveAnswer(() => {
      holdReads("/api/web/items/TRL-14");
      return posted("Hold");
    });
    await user.click(within(callout).getByRole("button", { name: "Hold" }));
    await waitFor(() => expect(outcome("Answered TRL-14: Hold")).toBeDefined());
    expect(callout).not.toBeInTheDocument();
    expect(screen.getAllByText("Hold")).toHaveLength(1);
  });

  test("a posted answer's tags and those already on the page are links before the item is read again", async () => {
    // the owner, for whom a bot's tag is a link too
    signedInAs("owner");
    serveItem(
      asking({
        timeline: [
          commentEntry("t1", since, {
            comment: {
              id: "c1",
              body: "After TRL-8, @Alpha.",
              sourceAuthor: null,
            },
          }),
        ],
        mentions: {
          bots: [{ name: "Alpha", id: "a-alpha" }],
          items: [
            {
              ref: "TRL-8",
              key: "TRL-8",
              title: "Roles",
              type: "issue",
              status: "open",
            },
          ],
        },
      }),
    );
    renderApp("/products/TRL/14");
    const user = userEvent.setup();
    await screen.findByRole("region", { name: "Waiting on Maya" });
    serveAnswer(() => {
      holdReads("/api/web/items/TRL-14");
      return posted("@Beta has TRL-9 now", {
        bots: [{ name: "Beta", id: "a-beta" }],
        items: [
          {
            ref: "TRL-9",
            key: "TRL-9",
            title: "Invites",
            type: "issue",
            status: "done",
          },
        ],
      });
    });
    await write(user, "TRL-14", "@Beta has TRL-9 now");
    await sendWritten(user, "TRL-14");
    expect(
      await screen.findByRole("link", { name: "TRL-9, Done, Invites" }),
    ).toBeInTheDocument();
    for (const name of ["@Beta", "TRL-8, Open, Roles", "@Alpha"]) {
      expect(screen.getByRole("link", { name })).toBeInTheDocument();
    }
  });

  test("someone it isn't waiting on reads the ask with nothing to press", async () => {
    signedInAs("member");
    serveItem(asking({ waitingOn: "Sam", waitingOnYou: false }));
    renderApp("/products/TRL/14");
    const callout = await screen.findByRole("region", {
      name: "Waiting on Sam",
    });
    expect(
      within(callout).getByText("Ship the invite flow?"),
    ).toBeInTheDocument();
    expect(within(callout).queryAllByRole("button")).toEqual([]);
  });

  test("an ask that ended first says so and keeps what was typed", async () => {
    signedInAs("member");
    serveItem(asking());
    renderApp("/products/TRL/14");
    const user = userEvent.setup();
    const callout = await screen.findByRole("region", {
      name: "Waiting on Maya",
    });
    serveAnswer(() => {
      serveItem(issue());
      return refusal(
        409,
        "ask_changed",
        "This ask was already answered or withdrawn.",
      );
    });
    await user.click(
      within(callout).getByRole("button", { name: "Answer TRL-14" }),
    );
    await user.keyboard("Not yet");
    await user.click(within(callout).getByRole("button", { name: "Send" }));
    await waitFor(() => expect(callout).not.toBeInTheDocument());
    await waitFor(() =>
      expect(outcome("TRL-14 is no longer waiting on you.")).toHaveTextContent(
        "You wrote: Not yet",
      ),
    );
  });

  test.each([
    {
      kind: "choice",
      send: (user: UserEvent) =>
        user.click(answersTo("TRL-14").getByRole("button", { name: "Hold" })),
      notice: /^TRL-14 is no longer waiting on you\.$/,
    },
    {
      kind: "written answer",
      send: (user: UserEvent) => sendWritten(user, "TRL-14"),
      notice: /^TRL-14 is no longer waiting on you\.\s*You wrote: Not yet$/,
    },
  ])(
    "a $kind sent again after no response isn't called unposted when the ask has ended",
    async ({ kind, send, notice }) => {
      signedInAs("member");
      serveItem(asking());
      const { queryClient } = renderApp("/products/TRL/14");
      const user = userEvent.setup();
      const callout = await screen.findByRole("region", {
        name: "Waiting on Maya",
      });
      if (kind === "written answer") await write(user, "TRL-14", "Not yet");
      serveAnswer(() => HttpResponse.error());
      await send(user);
      await answersTo("TRL-14").findByRole("alert");
      const sent = serveAnswer(() => {
        serveItem(issue());
        return ended();
      });
      await send(user);
      await waitFor(() => expect(callout).not.toBeInTheDocument());
      // the ask leaves before the refusal settles, and the notice can change until it has
      await waitFor(() => expect(queryClient.isMutating()).toBe(0));
      expect(sent).toHaveLength(1);
      expect(outcome("TRL-14 is no longer waiting on you.")).toHaveTextContent(
        notice,
      );
    },
  );

  test.each(whereabouts)(
    "an ask withdrawn under an unsent answer moves focus to the notice only if the box still had it: $where",
    async ({ go, follows }) => {
      signedInAs("member");
      serveItem(asking());
      const { queryClient } = renderApp("/products/TRL/14");
      const user = userEvent.setup();
      await screen.findByRole("region", { name: "Waiting on Maya" });
      await write(user, "TRL-14", "Not yet");
      await go(user);
      serveItem(issue());
      await act(() => queryClient.invalidateQueries());
      await waitFor(() => expect(outcome("You wrote: Not yet")).toBeDefined());
      expect(document.activeElement).toBe(
        follows ? outcome("You wrote: Not yet") : document.body,
      );
    },
  );

  test("text being written outlasts its ask being replaced, refused and withdrawn", async () => {
    signedInAs("member");
    serveItem(asking());
    const { queryClient } = renderApp("/products/TRL/14");
    const readAgain = (item: WebItemView) => {
      serveItem(item);
      return act(() => queryClient.invalidateQueries());
    };
    const user = userEvent.setup();
    await screen.findByRole("region", { name: "Waiting on Maya" });
    await write(user, "TRL-14", "Not yet");
    await readAgain(asking({ ask: "Which day suits?", waitingSince: later }));
    await screen.findByText("Which day suits?");
    const sent = serveAnswer(changed);
    await sendWritten(user, "TRL-14");
    await answersTo("TRL-14").findByRole("alert");
    expect(sent).toEqual([
      { key: "TRL-14", body: { waitingSince: since, body: "Not yet" } },
    ]);
    await user.keyboard(", ask again Friday");
    await readAgain(issue());
    await waitFor(() =>
      expect(outcome("TRL-14 is no longer waiting on you.")).toHaveTextContent(
        "You wrote: Not yet, ask again Friday",
      ),
    );
  });
});
