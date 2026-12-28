import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from "vitest";
import {
  IssueBreadcrumb,
  IssueView,
  type IssueViewProps,
} from "@/components/issue";
import type { EntryView } from "@/lib/api-types";
import { applyCompiledCss } from "@/test/compiled-css";
import {
  alpha,
  beta,
  commentEntry,
  commentFile,
  humanUi,
  issue,
  maya,
  noAnswers,
  note,
  statusEntry,
  teamAccess,
  todo,
  trail,
  waitEntry,
} from "@/test/fixtures";

function renderIssue(overrides: Partial<IssueViewProps> = {}) {
  const props: IssueViewProps = {
    issueKey: "TRL-14",
    issue: { status: "ready", data: issue() },
    viewer: { name: "Maya Chen" },
    onRetry: vi.fn(),
    onComment: vi.fn(),
    commentPending: false,
    commentError: null,
    tray: null,
    answers: noAnswers,
    shownImageId: null,
    onShowImage: vi.fn(),
    ...overrides,
  };
  const view = render(<IssueView {...props} />);
  return { props, ...view };
}

const focusRing = [
  "focus-visible:outline-2",
  "focus-visible:outline-offset-2",
  "focus-visible:outline-ring",
];

const absoluteTime = /^[A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2}$/;

/** TRL-15 as a todo whose created entry says Alpha filed it as an issue. */
function acceptedAsTodo() {
  const base = todo();
  return todo({
    timeline: base.timeline.map((e) =>
      e.kind === "item_created" ? { ...e, createdAs: "issue" as const } : e,
    ),
  });
}

describe("properties", () => {
  test("are plain text: no select, menu or editable field anywhere but the comment box", () => {
    renderIssue();
    for (const role of [
      "combobox",
      "listbox",
      "menu",
      "checkbox",
      "spinbutton",
      "slider",
    ]) {
      expect(screen.queryAllByRole(role), role).toEqual([]);
    }
    expect(screen.getAllByRole("textbox")).toEqual([
      screen.getByRole("textbox", { name: "Comment" }),
    ]);
  });

  test("show status, priority, estimate, assignee with avatar, labels and project", () => {
    renderIssue();
    const props = screen.getByRole("region", { name: "Properties" });
    expect(propertyValue("Status")).toHaveTextContent(/^In progress$/);
    expect(within(props).getByText("High")).toBeInTheDocument();
    expect(within(props).getByText("6 h")).toBeInTheDocument();
    expect(within(props).getByText("Alpha")).toBeInTheDocument();
    expect(
      within(props).getByRole("img", { name: "Alpha, bot" }),
    ).toBeInTheDocument();
    expect(within(props).queryByText("Bot")).toBeNull();
    expect(within(props).getByText("auth")).toBeInTheDocument();
    expect(
      within(props).getByRole("link", { name: "trail TRL" }),
    ).toHaveAttribute("href", "/products/TRL");
  });

  test("the product and project links draw the shared focus outline", () => {
    renderIssue({
      issue: { status: "ready", data: issue({ projects: [humanUi] }) },
    });
    const props = screen.getByRole("region", { name: "Properties" });
    const links = within(props).getAllByRole("link");
    expect(links).toHaveLength(2);
    for (const link of links) expect(link).toHaveClass(...focusRing);
  });

  test("a link row shows its title and its URL in mono, and opens safely", () => {
    renderIssue();
    const links = screen.getByRole("region", { name: "Links" });
    const link = within(links).getByRole("link");
    expect(link).toHaveAttribute(
      "href",
      "https://github.com/example/trail/pull/31",
    );
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(
      within(link).getByText("github.com/example/trail/pull/31"),
    ).toHaveClass("font-mono");
  });
});

describe("a parked item", () => {
  const parkedUntil = new Date(
    new Date().getFullYear(),
    11,
    26,
    9,
  ).toISOString();
  const parked = issue({
    workflowState: "parked",
    parkedUntil,
    parkedReason: "The price check runs then",
    parkedBy: alpha,
  });

  test("says until when, why and which bot parked it, with nothing to press", () => {
    renderIssue({ issue: { status: "ready", data: parked } });
    const region = screen.getByRole("region", {
      name: "Parked until Dec 26, 09:00",
    });
    expect(region).toHaveTextContent("The price check runs then");
    expect(region).toHaveTextContent(`Parked by ${alpha.name}`);
    expect(within(region).queryByRole("button")).toBeNull();
  });
});

describe("links", () => {
  test("a non-web URL is shown as text, never a live anchor", () => {
    renderIssue({
      issue: {
        status: "ready",
        data: issue({
          links: [
            { url: "javascript:alert(1)", title: "Totally a PR" },
            { url: "https://github.com/example/trail/pull/31", title: "PR" },
          ],
        }),
      },
    });
    const links = screen.getByRole("region", { name: "Links" });
    expect(within(links).getByText("Totally a PR")).toBeInTheDocument();
    expect(within(links).getByText("javascript:alert(1)")).toBeInTheDocument();
    // the https row beside it is still an anchor, so the absence below is a live read
    expect(
      within(links)
        .getAllByRole("link")
        .map((a) => a.getAttribute("href")),
    ).toEqual(["https://github.com/example/trail/pull/31"]);
    expect(links.querySelector('[href^="javascript:"]')).toBeNull();
  });

  const pull = (n: number) => `https://github.com/example/trail/pull/${n}`;
  const checkedAt = "2026-11-12T10:00:00.000Z";

  test.each(["/files", "/", "#issuecomment-4242", "/files?w=1#diff-abc"])(
    "a pull request link ending in %s the server sent no state for reads State unknown",
    (suffix) => {
      renderIssue({
        issue: {
          status: "ready",
          data: issue({ links: [{ url: pull(12) + suffix, title: "PR" }] }),
        },
      });
      expect(
        within(screen.getByRole("region", { name: "Links" })).getByRole("link"),
      ).toHaveAccessibleName(/^Pull request State unknown PR/);
    },
  );

  test.each([
    ["open", "Open", "lucide-git-pull-request"],
    ["draft", "Draft", "lucide-git-pull-request-draft"],
    ["merged", "Merged", "lucide-git-merge"],
    ["closed", "Closed", "lucide-git-pull-request-closed"],
  ] as const)(
    "a %s pull request reads %s with its glyph, in a name that says Pull request",
    (state, word, glyph) => {
      renderIssue({
        issue: {
          status: "ready",
          data: issue({
            links: [
              { url: pull(7), title: "Invite API", pr: { state, checkedAt } },
            ],
          }),
        },
      });
      const links = screen.getByRole("region", { name: "Links" });
      const link = within(links).getByRole("link", {
        name: `Pull request ${word} Invite API github.com/example/trail/pull/7`,
      });
      expect(within(link).getByText(word)).toBeInTheDocument();
      const icon = link.querySelector("svg");
      expect(icon).toHaveClass(glyph);
      expect(icon).toHaveAttribute("aria-hidden", "true");
    },
  );

  test("a pull request trail has no state for yet, or one the server left unread, reads State unknown", () => {
    renderIssue({
      issue: {
        status: "ready",
        data: issue({
          links: [
            { url: pull(8), title: "Private repo PR", pr: null },
            { url: pull(9), title: "Unread PR" },
          ],
        }),
      },
    });
    const links = screen.getByRole("region", { name: "Links" });
    const rows = within(links).getAllByRole("link");
    expect(rows.map((a) => a.textContent)).toEqual([
      "Pull request State unknown Private repo PR github.com/example/trail/pull/8",
      "Pull request State unknown Unread PR github.com/example/trail/pull/9",
    ]);
    for (const row of rows) {
      expect(row.querySelector("svg")).toHaveClass("lucide-git-pull-request");
    }
  });

  test("hovering a pull request row underlines its title only, not the state word or URL", () => {
    renderIssue({
      issue: {
        status: "ready",
        data: issue({
          links: [
            {
              url: pull(7),
              title: "Invite API",
              pr: { state: "merged", checkedAt },
            },
          ],
        }),
      },
    });
    const link = within(
      screen.getByRole("region", { name: "Links" }),
    ).getByRole("link");
    expect(link).toHaveClass("group");
    expect(link).not.toHaveClass("hover:underline");
    expect(within(link).getByText("Invite API")).toHaveClass(
      "group-hover:underline",
    );
    expect(within(link).getByText("Merged")).not.toHaveClass(
      "group-hover:underline",
    );
    expect(
      within(link).getByText("github.com/example/trail/pull/7"),
    ).not.toHaveClass("group-hover:underline");
  });

  test("several pull requests stack in the order they were added, each with its own state", () => {
    renderIssue({
      issue: {
        status: "ready",
        data: issue({
          links: [
            { url: pull(31), title: "B", pr: { state: "merged", checkedAt } },
            { url: pull(29), title: "A", pr: { state: "closed", checkedAt } },
          ],
        }),
      },
    });
    const links = screen.getByRole("region", { name: "Links" });
    const rows = within(links).getAllByRole("link");
    expect(rows.map((a) => a.getAttribute("href"))).toEqual([
      pull(31),
      pull(29),
    ]);
    expect(rows.map((a) => a.textContent)).toEqual([
      "Pull request Merged B github.com/example/trail/pull/31",
      "Pull request Closed A github.com/example/trail/pull/29",
    ]);
    expect(rows[0]?.querySelector("svg")).toHaveClass("lucide-git-merge");
    expect(rows[1]?.querySelector("svg")).toHaveClass(
      "lucide-git-pull-request-closed",
    );
  });

  test.each([
    "https://github.com/example/trail/pull/0",
    "https://github.com/example/../pull/7",
    "http://github.com/example/trail/pull/7",
    "https://github.com/example/trail/pull/12x",
    "https://github.com/example/trail/pull/12.diff",
    "https://github.com/example/trail/pulls/12",
    "https://github.com/example/trail/pull/",
  ])("a pr-less link to %s is not read as a pull request", (url) => {
    renderIssue({
      issue: {
        status: "ready",
        data: issue({ links: [{ url, title: "Not a PR" }] }),
      },
    });
    const links = screen.getByRole("region", { name: "Links" });
    expect(within(links).getByText("Not a PR")).toBeInTheDocument();
    expect(within(links).queryByText("State unknown")).toBeNull();
  });

  test("a pr-less pull request url in any case reads State unknown", () => {
    renderIssue({
      issue: {
        status: "ready",
        data: issue({
          links: [
            { url: "https://GitHub.com/Example/Trail/pull/7", title: "Shouty" },
          ],
        }),
      },
    });
    const links = screen.getByRole("region", { name: "Links" });
    expect(within(links).getByText("State unknown")).toBeInTheDocument();
  });

  test("a link without a title shows its address once", () => {
    renderIssue({
      issue: {
        status: "ready",
        data: issue({
          links: ["https://example.com/spec", pull(12)].map((url) => ({
            url,
            title: url,
          })),
        }),
      },
    });
    const links = screen.getByRole("region", { name: "Links" });
    expect(
      within(links)
        .getAllByRole("link")
        .map((a) => a.textContent),
    ).toEqual([
      "example.com/spec",
      "Pull request State unknown github.com/example/trail/pull/12",
    ]);
  });

  test("a link that is not a pull request keeps its plain row, with no state line", () => {
    renderIssue({
      issue: {
        status: "ready",
        data: issue({
          links: [
            { url: "https://example.com/spec", title: "Spec" },
            { url: "https://github.com/example/trail/issues/4", title: "Bug" },
          ],
        }),
      },
    });
    const links = screen.getByRole("region", { name: "Links" });
    expect(within(links).queryByText(/Pull request/)).toBeNull();
    expect(
      within(links).queryByText(/^(Open|Draft|Merged|Closed|State unknown)$/),
    ).toBeNull();
    const spec = within(links).getByText("Spec").closest("a");
    expect(spec?.querySelector("svg")).toHaveClass("lucide-link");
    expect(
      within(spec as HTMLElement).getByText("example.com/spec"),
    ).toHaveClass("font-mono");
  });
});

describe("long comments", () => {
  const line = 19;
  let linesPerBlock = 1;
  let subpixel = 0;
  let resized: (() => void)[] = [];
  const realObserver = window.ResizeObserver;
  let lineHeight: HTMLStyleElement;

  // jsdom has no layout: each paragraph or list item renders `linesPerBlock` lines of 19px,
  // and a box carrying the clamp renders no taller than 4 of them
  beforeEach(() => {
    linesPerBlock = 1;
    subpixel = 0;
    resized = [];
    lineHeight = document.createElement("style");
    lineHeight.textContent = `[data-entry-id] * { line-height: ${line}px; }`;
    document.head.append(lineHeight);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        const blocks = this.querySelectorAll("p, li").length;
        const height = blocks * linesPerBlock * line + subpixel;
        return DOMRect.fromRect({
          height: this.classList.contains("max-h-[4lh]")
            ? Math.min(height, 4 * line)
            : height,
        });
      },
    );
    window.ResizeObserver = class {
      constructor(callback: () => void) {
        resized.push(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  });
  afterEach(() => {
    lineHeight.remove();
    vi.restoreAllMocks();
    window.ResizeObserver = realObserver;
  });

  const paragraphs = (n: number) =>
    Array.from({ length: n }, (_, i) => `Paragraph ${i + 1}.`).join("\n\n");

  function renderComments(...bodies: string[]) {
    return renderIssue({
      issue: {
        status: "ready",
        data: issue({
          timeline: bodies.map((body, i) =>
            commentEntry(`c${i}`, `2026-11-1${i}T10:00:00.000Z`, {
              comment: { id: `cc${i}`, body, sourceAuthor: null },
            }),
          ),
        }),
      },
    });
  }

  test("a comment of 6 or more lines collapses behind Show more", () => {
    renderComments(paragraphs(6));
    const button = screen.getByRole("button", {
      name: "Show more of the comment by Alpha",
    });
    expect(button).toHaveTextContent("Show more");
    expect(button).toHaveAttribute("aria-expanded", "false");
    const body = document.getElementById(
      button.getAttribute("aria-controls") ?? "",
    );
    expect(body).toHaveClass("max-h-[4lh]", "overflow-hidden");
    expect(body).toHaveTextContent("Paragraph 6.");
  });

  test("a comment's files show while its text is folded, and don't count toward the fold", () => {
    const withFile = (id: string, body: string) =>
      commentEntry(id, `2026-11-1${id}T10:00:00.000Z`, {
        comment: {
          id: `cc${id}`,
          body,
          sourceAuthor: null,
          files: [commentFile(`scans-${id}.csv`)],
        },
      });
    renderIssue({
      issue: {
        status: "ready",
        data: issue({
          timeline: [
            withFile("0", paragraphs(6)),
            // with the file's row it would be 6
            withFile("1", paragraphs(5)),
          ],
        }),
      },
    });
    const button = screen.getByRole("button", { name: /^Show more/ });
    const body = document.getElementById(
      button.getAttribute("aria-controls") ?? "",
    );
    const link = screen.getByRole("link", { name: /^Download scans-0.csv/ });
    expect(body).toHaveTextContent("Paragraph 6.");
    expect(body).not.toContainElement(link);
  });

  test("a comment of 5 lines or fewer renders in full with no control", () => {
    renderComments(paragraphs(5), paragraphs(1));
    expect(screen.queryByRole("button", { name: /^Show / })).toBeNull();
    expect(document.querySelector(".max-h-\\[4lh\\]")).toBeNull();
  });

  test("a change sharing a comment's entry stays outside its clip and its line count", () => {
    const when = "2026-11-10T10:00:00.000Z";
    const renderWithChange = (lines: number) =>
      renderIssue({
        issue: {
          status: "ready",
          data: issue({
            timeline: [
              commentEntry("c", when, {
                comment: {
                  id: "cc",
                  body: paragraphs(lines),
                  sourceAuthor: null,
                },
              }),
              statusEntry("s", when),
            ],
          }),
        },
      });
    renderWithChange(6);
    const button = screen.getByRole("button", { name: /^Show more/ });
    const body = document.getElementById(
      button.getAttribute("aria-controls") ?? "",
    );
    const change = document.querySelector('[data-entry-id="s"]');
    expect(body).toHaveClass("max-h-[4lh]");
    expect(change).toHaveTextContent("changed status from In progress to Done");
    expect(body?.contains(change)).toBe(false);
    cleanup();
    renderWithChange(5);
    expect(screen.queryByRole("button", { name: /^Show / })).toBeNull();
  });

  test("a body a fraction of a pixel under 6 lines still counts as 6", () => {
    subpixel = -0.4;
    renderComments(paragraphs(6));
    expect(screen.getByRole("button", { name: /^Show more/ })).toBeVisible();
  });

  test("a body more than half a pixel under 6 lines is 5 lines and renders in full", () => {
    subpixel = -0.6;
    renderComments(paragraphs(6));
    expect(screen.queryByRole("button", { name: /^Show / })).toBeNull();
  });

  // a real ResizeObserver fires when the measured content resizes (a narrower column, a font
  // landing); relayout() fires it on demand, so a test can show opening and closing leave the count alone
  const relayout = () =>
    act(() => {
      for (const callback of resized) callback();
    });

  test("Show more opens the body, flips the label and aria-expanded, and keeps focus; Show less closes it", async () => {
    const user = userEvent.setup();
    renderComments(paragraphs(7));
    relayout();
    const button = screen.getByRole("button", { name: /^Show more/ });
    const body = document.getElementById(
      button.getAttribute("aria-controls") ?? "",
    );

    await user.click(button);
    relayout();
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(button).toHaveAccessibleName("Show less of the comment by Alpha");
    expect(button).toHaveTextContent("Show less");
    expect(button).toHaveFocus();
    expect(body).not.toHaveClass("max-h-[4lh]");

    await user.keyboard("{Enter}");
    relayout();
    expect(button).toBeInTheDocument();
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(body).toHaveClass("max-h-[4lh]");
    await user.keyboard(" ");
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(button).toHaveFocus();
  });

  test("tabbing onto a link the clamp hides opens the comment", async () => {
    const user = userEvent.setup();
    renderComments(
      `${paragraphs(6)}\n\nSee [the spec](https://example.com/spec).`,
    );
    const button = screen.getByRole("button", { name: /^Show more/ });
    const link = screen.getByRole("link", { name: "the spec" });
    for (let i = 0; i < 50 && document.activeElement !== link; i++) {
      await user.tab();
    }
    expect(link).toHaveFocus();
    expect(button).toHaveAttribute("aria-expanded", "true");
  });

  function renderVisibleLink() {
    const view = renderComments(
      `See [the spec](https://example.com/spec).\n\n${paragraphs(6)}`,
    );
    const link = screen.getByRole("link", { name: "the spec" });
    // jsdom can't open a new tab and logs "Not implemented" when asked to
    link.addEventListener("click", (e) => e.preventDefault());
    return {
      view,
      button: screen.getByRole("button", { name: /^Show more/ }),
      link,
    };
  }

  test("clicking a link in the visible lines focuses it and leaves the comment collapsed", async () => {
    const user = userEvent.setup();
    const { button, link } = renderVisibleLink();
    await user.click(link);
    expect(link).toHaveFocus();
    expect(button).toHaveAttribute("aria-expanded", "false");
  });

  test("coming back to the window with focus on a link in the visible lines leaves the comment collapsed", async () => {
    const user = userEvent.setup();
    const { button, link } = renderVisibleLink();
    await user.click(link);
    // the link opened a new tab: the window loses focus, then regains it and re-focuses the link
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    fireEvent.focusOut(link);
    hasFocus.mockReturnValue(true);
    fireEvent.focusIn(link);
    expect(button).toHaveAttribute("aria-expanded", "false");
  });

  test("a link that lost focus inside the window still opens the comment when Tab returns to it", async () => {
    const user = userEvent.setup();
    const { button, link } = renderVisibleLink();
    await user.click(link);
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    act(() => link.blur());
    expect(button).toHaveAttribute("aria-expanded", "false");
    act(() => link.focus());
    expect(button).toHaveAttribute("aria-expanded", "true");
  });

  test("after the window comes back with focus elsewhere, Tab onto the link that left with it opens the comment", async () => {
    const user = userEvent.setup();
    const { button, link } = renderVisibleLink();
    await user.click(link);
    // the window loses focus to the address bar, then Tab comes back in onto the next control
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    act(() => link.blur());
    hasFocus.mockReturnValue(true);
    act(() => button.focus());
    expect(button).toHaveAttribute("aria-expanded", "false");
    await user.tab({ shift: true });
    expect(link).toHaveFocus();
    expect(button).toHaveAttribute("aria-expanded", "true");
  });

  // the return listener ends with its AbortSignal; the focusin signals handed to document, in order
  function watchReturnListeners() {
    const signals: AbortSignal[] = [];
    const add = document.addEventListener.bind(document);
    vi.spyOn(document, "addEventListener").mockImplementation(
      (type: string, listener: unknown, options?: unknown) => {
        const signal = (options as AddEventListenerOptions | undefined)?.signal;
        if (type === "focusin" && signal) signals.push(signal);
        add(
          type,
          listener as EventListener,
          options as AddEventListenerOptions,
        );
      },
    );
    return signals;
  }

  test("unmounting a comment with the window-return listener pending removes the listener", async () => {
    const user = userEvent.setup();
    const { view, link } = renderVisibleLink();
    await user.click(link);
    const signals = watchReturnListeners();
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    fireEvent.focusOut(link);
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);
    view.unmount();
    expect(signals[0]?.aborted).toBe(true);
  });

  test("a second window-leave replaces the pending return listener instead of stacking another", async () => {
    const user = userEvent.setup();
    const { link } = renderVisibleLink();
    await user.click(link);
    const signals = watchReturnListeners();
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    fireEvent.focusOut(link);
    fireEvent.focusOut(link);
    expect(signals).toHaveLength(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
  });

  test("tapping a link in the visible lines leaves the comment collapsed", async () => {
    const user = userEvent.setup();
    const { button, link } = renderVisibleLink();
    // touch sends pointerup before the compat mousedown that focuses the link
    await user.pointer({ keys: "[TouchA]", target: link });
    expect(link).toHaveFocus();
    expect(button).toHaveAttribute("aria-expanded", "false");
  });

  test("a press that ends outside the body doesn't stop Tab opening it", async () => {
    const user = userEvent.setup();
    renderComments(
      `${paragraphs(6)}\n\nSee [the spec](https://example.com/spec).`,
    );
    const button = screen.getByRole("button", { name: /^Show more/ });
    const link = screen.getByRole("link", { name: "the spec" });
    await user.pointer([
      { keys: "[MouseLeft>]", target: screen.getByText("Paragraph 1.") },
      { target: button },
      { keys: "[/MouseLeft]" },
    ]);
    for (let i = 0; i < 50 && document.activeElement !== link; i++) {
      await user.tab();
    }
    expect(link).toHaveFocus();
    expect(button).toHaveAttribute("aria-expanded", "true");
  });

  test("Show less scrolls its button into view; mounting and Show more do not", async () => {
    const user = userEvent.setup();
    const scrolled = vi.spyOn(Element.prototype, "scrollIntoView");
    renderComments(paragraphs(7));
    const button = screen.getByRole("button", { name: /^Show more/ });
    expect(scrolled).not.toHaveBeenCalled();

    await user.click(button);
    expect(scrolled).not.toHaveBeenCalled();

    await user.click(button);
    expect(scrolled).toHaveBeenCalledTimes(1);
    expect(scrolled).toHaveBeenCalledWith({ block: "nearest" });
    expect(scrolled.mock.contexts[0]).toBe(button);
  });

  test("each comment keeps its own state: opening one leaves the others", async () => {
    const user = userEvent.setup();
    renderComments(paragraphs(6), paragraphs(2), paragraphs(8));
    const [first, last] = screen.getAllByRole("button", {
      name: /^Show more/,
    });
    await user.click(first as HTMLElement);
    expect(first).toHaveAttribute("aria-expanded", "true");
    expect(last).toHaveAttribute("aria-expanded", "false");
    expect(screen.getAllByRole("button", { name: /^Show / })).toHaveLength(2);
  });

  test("re-measures when the body resizes: a comment that wraps past 5 lines gains the control", () => {
    renderComments(paragraphs(3));
    expect(screen.queryByRole("button", { name: /^Show / })).toBeNull();
    linesPerBlock = 2;
    relayout();
    expect(screen.getByRole("button", { name: /^Show more/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });
});

describe("timeline", () => {
  const entries = () => [
    ...document.querySelectorAll<HTMLElement>("[data-entry-id]"),
  ];

  test("renders oldest first, in the order the server sent", () => {
    renderIssue();
    expect(entries().map((e) => e.dataset.entryId)).toEqual([
      "t1",
      "t2",
      "t3",
      "t4",
    ]);
  });

  test("every entry from a new author carries an avatar named for its kind, no kind pill, and an absolute Mon D, HH:mm time", () => {
    renderIssue();
    for (const entry of entries()) {
      expect(
        within(entry).getByRole("img", { name: /, (bot|person)$/ }),
      ).toBeInTheDocument();
      expect(within(entry).queryByText(/^(Bot|Human)$/)).toBeNull();
      const times = entry.querySelectorAll("time");
      expect(times).toHaveLength(1);
      expect(times[0]?.textContent).toMatch(absoluteTime);
    }
  });

  test("a comment shows its body and a change reads in words", () => {
    renderIssue();
    const [created, priority, comment, status] = entries();
    expect(created).toHaveTextContent("filed this issue");
    expect(priority).toHaveTextContent("set priority to High");
    expect(comment).toHaveTextContent("Owner only for invites.");
    expect(status).toHaveTextContent("changed status from Open to In progress");
  });

  test("a label change names every label added and removed", () => {
    renderIssue({
      issue: {
        status: "ready",
        data: issue({
          timeline: [
            {
              kind: "labels_changed",
              id: "labels",
              createdAt: "2026-11-09T14:03:00.000Z",
              actor: alpha,
              product: trail,
              project: null,
              item: {
                key: "TRL-14",
                title: "Team access",
                type: "issue",
                waitingOn: null,
                ask: null,
                waitingSince: null,
                choices: null,
              },
              added: ["auth", "ui"],
              removed: ["bug"],
            },
          ],
        }),
      },
    });
    expect(entries()[0]).toHaveTextContent(
      "added labels auth ui removed labels bug",
    );
  });

  test("accepting an issue reads as a change from Triage, not Open to Open", () => {
    const base = issue();
    renderIssue({
      issue: {
        status: "ready",
        data: {
          ...base,
          timeline: base.timeline.map((e) =>
            e.kind === "status_changed"
              ? { ...e, from: "triage", to: "open" }
              : e,
          ),
        },
      },
    });
    const status = entries().at(-1);
    expect(status).toHaveTextContent("changed status from Triage to Open");
  });

  test("a change into triage reads to Triage, not Open", () => {
    const base = issue();
    renderIssue({
      issue: {
        status: "ready",
        data: {
          ...base,
          timeline: base.timeline.map((e) =>
            e.kind === "status_changed"
              ? { ...e, from: "open", to: "triage" }
              : e,
          ),
        },
      },
    });
    const status = entries().at(-1);
    expect(status).toHaveTextContent("changed status from Open to Triage");
  });

  test("comments have no edit or delete", () => {
    renderIssue();
    const [, , comment] = entries();
    if (!comment) throw new Error("no comment");
    expect(within(comment).queryAllByRole("button")).toEqual([]);
  });
});

describe("timeline grouping", () => {
  // local-time constructors keep these independent of the machine's time zone
  const at = (day: number, h: number, m: number, s = 0, year = 2026) =>
    new Date(year, 10, day, h, m, s).toISOString();
  const priority = (
    id: string,
    createdAt: string,
    actor: EntryView["actor"] = alpha,
  ): EntryView => ({
    kind: "priority_changed",
    id,
    createdAt,
    actor,
    product: trail,
    project: null,
    item: {
      key: "TRL-14",
      title: "Team access",
      type: "issue",
      waitingOn: null,
      ask: null,
      waitingSince: null,
      choices: null,
    },
    from: 0,
    to: 2,
  });

  /** Each `<li>` as the ids it holds, whether it shows the author, and its number of times. */
  function timelineOf(...timeline: EntryView[]) {
    renderIssue({ issue: { status: "ready", data: issue({ timeline }) } });
    const section = screen.getByRole("region", { name: "Activity" });
    const list = section.querySelector("ol") as HTMLElement;
    const items = [...list.children] as HTMLElement[];
    return items.map((li) => ({
      li,
      ids: [li, ...li.querySelectorAll<HTMLElement>("[data-entry-id]")].flatMap(
        (el) => el.dataset.entryId ?? [],
      ),
      named:
        within(li).queryByRole("img", { name: /, (bot|person)$/ }) !== null,
      times: li.querySelectorAll("time").length,
    }));
  }
  const shape = (groups: ReturnType<typeof timelineOf>) =>
    groups.map(({ ids, named, times }) => ({ ids, named, times }));

  test("a change and a comment by one author in one minute are one entry with one time, in the order sent", () => {
    const groups = timelineOf(
      priority("p", at(9, 10, 5, 2)),
      commentEntry("c", at(9, 10, 5, 40)),
    );
    expect(shape(groups)).toEqual([{ ids: ["p", "c"], named: true, times: 1 }]);
  });

  test("a change after the comment joins it too, below the comment", () => {
    const groups = timelineOf(
      priority("p1", at(9, 10, 5)),
      commentEntry("c", at(9, 10, 5)),
      priority("p2", at(9, 10, 5)),
    );
    expect(shape(groups)).toEqual([
      { ids: ["p1", "c", "p2"], named: true, times: 1 },
    ]);
  });

  test("a second comment in the same minute starts its own entry, with its own time and no second name", () => {
    const groups = timelineOf(
      commentEntry("c1", at(9, 10, 5)),
      commentEntry("c2", at(9, 10, 5)),
    );
    expect(shape(groups)).toEqual([
      { ids: ["c1"], named: true, times: 1 },
      { ids: ["c2"], named: false, times: 1 },
    ]);
  });

  test("one author through a day is named once, and every later entry still names them to a screen reader", () => {
    const groups = timelineOf(
      commentEntry("c1", at(9, 10, 5)),
      priority("p", at(9, 11, 0)),
      commentEntry("c2", at(9, 12, 30)),
    );
    expect(shape(groups)).toEqual([
      { ids: ["c1"], named: true, times: 1 },
      { ids: ["p"], named: false, times: 1 },
      { ids: ["c2"], named: false, times: 1 },
    ]);
    for (const { li } of groups.slice(1))
      expect(within(li).getByText("Alpha")).toHaveClass("sr-only");
  });

  test("two authors never share an entry, and each is named", () => {
    const groups = timelineOf(
      priority("a", at(9, 10, 5)),
      priority("b", at(9, 10, 5), beta),
      priority("c", at(9, 10, 5)),
    );
    expect(shape(groups)).toEqual([
      { ids: ["a"], named: true, times: 1 },
      { ids: ["b"], named: true, times: 1 },
      { ids: ["c"], named: true, times: 1 },
    ]);
    const authors = groups.map(({ li }) =>
      within(li)
        .getByRole("img", { name: /, (bot|person)$/ })
        .getAttribute("aria-label"),
    );
    expect(authors).toEqual(["Alpha, bot", "Beta, bot", "Alpha, bot"]);
  });

  test("the name comes back on a new day by the viewer's clock, not UTC's", () => {
    vi.stubEnv("TZ", "Asia/Kolkata");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const midnight = timelineOf(
      priority("late", "2026-11-09T18:29:00.000Z"),
      priority("early", "2026-11-09T18:30:00.000Z"),
    );
    expect(midnight.map((g) => g.named)).toEqual([true, true]);
    cleanup();
    const midnightInUtc = timelineOf(
      priority("before", "2026-11-09T23:59:00.000Z"),
      priority("after", "2026-11-10T00:01:00.000Z"),
    );
    expect(midnightInUtc.map((g) => g.named)).toEqual([true, false]);
  });

  test("the same minute a year apart is two named entries, though both times read alike", () => {
    const groups = timelineOf(
      priority("then", at(9, 10, 5, 0, 2025)),
      priority("now", at(9, 10, 5)),
    );
    expect(shape(groups)).toEqual([
      { ids: ["then"], named: true, times: 1 },
      { ids: ["now"], named: true, times: 1 },
    ]);
  });

  test("an imported comment never joins its importer's own entry, and shows who wrote it", () => {
    const imported = commentEntry("old", at(9, 10, 5), {
      comment: { id: "c-old", body: "From before.", sourceAuthor: "Jordan" },
    });
    const groups = timelineOf(
      priority("before", at(9, 10, 5)),
      imported,
      priority("after", at(9, 10, 5)),
    );
    expect(shape(groups)).toEqual([
      { ids: ["before"], named: true, times: 1 },
      { ids: ["old"], named: true, times: 1 },
      { ids: ["after"], named: true, times: 1 },
    ]);
    expect(groups[1]?.li).toHaveTextContent("originally by Jordan");
  });

  test("a later imported comment that shows no name still tells a screen reader who wrote it", () => {
    const imported = (id: string, createdAt: string) =>
      commentEntry(id, createdAt, {
        comment: {
          id: `c-${id}`,
          body: "From before.",
          sourceAuthor: "Jordan",
        },
      });
    const [, later] = timelineOf(
      imported("old1", at(9, 10, 5)),
      imported("old2", at(9, 11, 0)),
    );
    if (!later) throw new Error("no second entry");
    expect(later.named).toBe(false);
    expect(
      within(later.li).getByText("Alpha originally by Jordan"),
    ).toHaveClass("sr-only");
  });

  test("a kind the page has no words for leaves no empty entry and parts nothing", () => {
    const groups = timelineOf(
      priority("p", at(9, 10, 5)),
      { ...priority("x", at(9, 10, 5)), kind: "from_a_newer_server" } as never,
      commentEntry("c", at(9, 10, 5)),
    );
    expect(shape(groups)).toEqual([{ ids: ["p", "c"], named: true, times: 1 }]);
  });
});

describe("comment box", () => {
  test("Comment is aria-disabled with its reason while the box is empty or only whitespace", async () => {
    const user = userEvent.setup();
    renderIssue();
    const button = screen.getByRole("button", { name: "Comment" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAccessibleDescription("Write something to post it");
    // focusable while held, so the reason is read where the operator stands
    expect(button).toBeEnabled();
    await user.type(screen.getByRole("textbox", { name: "Comment" }), "   ");
    expect(button).toHaveAttribute("aria-disabled", "true");
    await user.type(
      screen.getByRole("textbox", { name: "Comment" }),
      "Looks right",
    );
    expect(button).not.toHaveAttribute("aria-disabled");
    expect(screen.queryByText("Write something to post it")).toBeNull();
  });

  test("an empty box posts nothing", async () => {
    const user = userEvent.setup();
    const { props } = renderIssue();
    screen.getByRole("button", { name: "Comment" }).focus();
    await user.keyboard("{Enter}");
    expect(props.onComment).not.toHaveBeenCalled();
  });

  test("Comment sends the trimmed body", async () => {
    const user = userEvent.setup();
    const { props } = renderIssue();
    await user.type(
      screen.getByRole("textbox", { name: "Comment" }),
      "  Ship it  ",
    );
    await user.click(screen.getByRole("button", { name: "Comment" }));
    expect(props.onComment).toHaveBeenCalledWith({
      body: "Ship it",
      fileIds: [],
    });
  });

  test('says "Commenting as {name}" with no kind pill', () => {
    renderIssue();
    const line = screen.getByText(/^Commenting as/);
    expect(line).toHaveTextContent("Commenting as Maya Chen");
    expect(within(line).queryByText("Human")).toBeNull();
  });

  test("the box is labelled Comment above it, with no placeholder", () => {
    renderIssue();
    const box = screen.getByRole("textbox", { name: "Comment" });
    expect(box).not.toHaveAttribute("placeholder");
    const label = document.querySelector(`label[for="${box.id}"]`);
    expect(label).not.toHaveClass("sr-only");
  });

  test("clears once the comment lands, and keeps the text when it fails", async () => {
    const user = userEvent.setup();
    const { props, rerender } = renderIssue();
    const box = screen.getByRole("textbox", { name: "Comment" });
    await user.type(box, "First");
    rerender(<IssueView {...props} commentPending />);
    expect(screen.getByRole("button", { name: "Commenting…" })).toHaveAttribute(
      "aria-busy",
      "true",
    );
    rerender(
      <IssueView
        {...props}
        commentPending={false}
        commentError="Couldn't post."
      />,
    );
    expect(box).toHaveValue("First");
    expect(screen.getByText("Couldn't post.")).toBeInTheDocument();
    rerender(<IssueView {...props} commentPending />);
    rerender(
      <IssueView {...props} commentPending={false} commentError={null} />,
    );
    expect(box).toHaveValue("");
  });
});

describe("states", () => {
  test("a failed load names the key and retries", async () => {
    const user = userEvent.setup();
    const { props } = renderIssue({ issue: { status: "error" } });
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load TRL-14");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Something went wrong on our side. Try again.",
    );
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(props.onRetry).toHaveBeenCalledOnce();
  });

  test("not found reads like any missing page", () => {
    renderIssue({ issue: { status: "not_found" } });
    expect(
      screen.getByRole("heading", { name: "Page not found" }),
    ).toBeInTheDocument();
  });

  test("loading is announced once", () => {
    renderIssue({ issue: { status: "loading" } });
    expect(screen.getByRole("status")).toHaveTextContent("Loading");
  });
});

/** The line under the title. */
const byline = () => {
  const line = screen.getByRole("heading", { level: 1 }).nextElementSibling;
  if (!(line instanceof HTMLElement)) throw new Error("no byline");
  return line;
};
const propertiesRegion = () =>
  screen.getByRole("region", { name: "Properties" });
const termsOf = (region: HTMLElement) =>
  [...region.querySelectorAll("dt")].map((dt) => dt.textContent);
const propertyValue = (label: string) => {
  const dt = [...propertiesRegion().querySelectorAll("dt")].find(
    (term) => term.textContent === label,
  );
  const dd = dt?.nextElementSibling;
  if (!(dd instanceof HTMLElement)) throw new Error(`no ${label} value`);
  return dd;
};

describe("result", () => {
  const ended = (overrides: Partial<ReturnType<typeof issue>>) =>
    renderIssue({
      issue: { status: "ready", data: issue({ status: "done", ...overrides }) },
    });

  test("a done item's result stands above the description", () => {
    ended({ result: "Live in 2.1" });
    const result = screen.getByRole("region", { name: "Result" });
    expect(within(result).getByText("Live in 2.1")).toBeInTheDocument();
    expect(
      result.compareDocumentPosition(
        screen.getByText("Invited people sign in with GitHub."),
      ) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  test("a canceled item's result is labelled as the reason", () => {
    ended({ status: "canceled", result: "A duplicate of TRL-9" });
    expect(
      screen.getByRole("region", { name: "Why it was canceled" }),
    ).toHaveTextContent("A duplicate of TRL-9");
    expect(screen.queryByRole("region", { name: "Result" })).toBeNull();
  });

  test("a done item without a result has no Result section", () => {
    ended({ result: null });
    expect(screen.queryByRole("region", { name: "Result" })).toBeNull();
  });

  test("web addresses are links without the punctuation around them; markdown and other schemes stay as typed", () => {
    const text =
      "**Live** (see https://a.example/x). Also https://b.example/y_(z)?q=1, not javascript:alert(1)";
    ended({ result: text });
    const result = screen.getByRole("region", { name: "Result" });
    expect(
      within(result)
        .getAllByRole("link")
        .map((a) => [a.textContent, a.getAttribute("href")]),
    ).toEqual([
      ["https://a.example/x", "https://a.example/x"],
      ["https://b.example/y_(z)?q=1", "https://b.example/y_(z)?q=1"],
    ]);
    expect(result).toHaveTextContent(text);
  });
});

describe("reading order", () => {
  test("the description comes before Properties", () => {
    renderIssue();
    const description = screen.getByText("Invited people sign in with GitHub.");
    expect(
      description.compareDocumentPosition(propertiesRegion()) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  test("below lg the page reads description, properties, links, about, notes, activity, comment box", () => {
    renderIssue({
      issue: {
        status: "ready",
        data: issue({
          about: [
            {
              key: "TRL-15",
              title: "Back up the volume with Litestream",
              type: "todo",
              status: "open",
            },
          ],
          notes: [
            {
              key: "TRL-31",
              title: "Why the feed reads newest first",
              type: "note",
              status: "current",
            },
          ],
          notesCount: { current: 1, archived: 0 },
        }),
      },
    });
    const inOrder = [
      screen.getByRole("heading", { level: 1 }),
      screen.getByText("Invited people sign in with GitHub."),
      propertiesRegion(),
      screen.getByRole("region", { name: "Links" }),
      screen.getByRole("region", { name: "About" }),
      screen.getByRole("region", { name: "Notes" }),
      screen.getByRole("region", { name: "Activity" }),
      screen.getByRole("textbox", { name: "Comment" }),
    ];
    inOrder.slice(1).forEach((later, i) => {
      const earlier = inOrder[i] as HTMLElement;
      expect(
        earlier.compareDocumentPosition(later) &
          Node.DOCUMENT_POSITION_FOLLOWING,
        `${later.textContent?.slice(0, 20)} after ${earlier.textContent?.slice(0, 20)}`,
      ).toBeTruthy();
    });
  });

  test("the header carries the workflow state for the phone, and Properties the status", () => {
    renderIssue({
      issue: {
        status: "ready",
        data: issue({ status: "open", workflowState: "blocked" }),
      },
    });
    const header = screen.getByRole("banner");
    expect(within(header).getByText("Blocked")).toHaveClass("lg:hidden");
    expect(within(header).queryByText("Open")).toBeNull();
    expect(propertyValue("Status")).toHaveTextContent(/^Open$/);
    expect(propertyValue("Workflow")).toHaveTextContent(/^Blocked$/);
  });

  test.each([
    ["in_progress", "in_progress"],
    ["done", "done"],
  ] as const)(
    "status %s with workflow state %s has no Workflow row: Status says it",
    (status, workflowState) => {
      renderIssue({
        issue: { status: "ready", data: issue({ status, workflowState }) },
      });
      expect(termsOf(propertiesRegion())).not.toContain("Workflow");
    },
  );

  test.each(["triage", "canceled"] as const)(
    "an item in %s has no workflow row: its status is all there is",
    (status) => {
      renderIssue({
        issue: {
          status: "ready",
          data: issue({ status, workflowState: status }),
        },
      });
      expect(termsOf(propertiesRegion())).not.toContain("Workflow");
    },
  );

  test.each([
    [
      "an item in triage",
      () => issue({ status: "triage", workflowState: "triage" }),
      "Open",
    ],
    [
      "a canceled item",
      () => issue({ status: "canceled", workflowState: "canceled" }),
      "Canceled",
    ],
    ["a note", () => note({ status: "archived" }), "Archived"],
  ] as const)(
    "the header carries the status of %s, which has no workflow row, for the phone",
    (_, data, label) => {
      renderIssue({ issue: { status: "ready", data: data() } });
      expect(
        within(screen.getByRole("banner")).getByText(label),
      ).toBeInTheDocument();
    },
  );

  test("at lg the header is one unwrapped column, so the byline sits under the full-width title", () => {
    renderIssue();
    // a wrapping column breaks the basis-full title and the byline into side-by-side columns
    expect(screen.getByRole("banner")).toHaveClass(
      "lg:flex-col",
      "lg:flex-nowrap",
    );
  });
});

describe("item type", () => {
  test("properties run Status, Workflow, Priority, Estimate, Assignee, Labels, Product, Projects, Created, Updated", () => {
    renderIssue({
      issue: {
        status: "ready",
        data: issue({ status: "open", workflowState: "ready" }),
      },
    });
    expect(termsOf(propertiesRegion())).toEqual([
      "Status",
      "Workflow",
      "Priority",
      "Estimate",
      "Assignee",
      "Labels",
      "Product",
      "Projects",
      "Created",
      "Updated",
    ]);
  });

  test("an issue: the inbox glyph and the word Issue in the byline, filed by its creator", () => {
    renderIssue();
    const line = byline();
    const glyph = within(line).getByText("Issue").querySelector("svg");
    expect(glyph).toHaveAttribute("data-item-type", "issue");
    expect(glyph).toHaveClass("lucide-inbox");
    expect(line).toHaveTextContent(/Issue\s*TRL-14\s*filed by.*Beta/);
    expect(within(line).getByRole("img", { name: "Beta, bot" })).toBeVisible();
    expect(within(line).queryByText("Bot")).toBeNull();
  });

  test("a todo: the Todo badge with the list glyph, planned by its creator", () => {
    renderIssue({
      issueKey: "TRL-15",
      issue: { status: "ready", data: todo() },
    });
    const line = byline();
    const glyph = within(line).getByText("Todo").querySelector("svg");
    expect(glyph).toHaveAttribute("data-item-type", "todo");
    expect(glyph).toHaveClass("lucide-list-todo");
    expect(line).toHaveTextContent(/Todo\s*TRL-15\s*planned by.*Alpha/);
  });

  test("a person's issue is filed by them, their avatar named a person", () => {
    renderIssue({ issue: { status: "ready", data: issue({ creator: maya }) } });
    const line = byline();
    expect(line).toHaveTextContent(/filed by.*Maya Chen/);
    expect(
      within(line).getByRole("img", { name: "Maya Chen, person" }),
    ).toBeInTheDocument();
  });

  test("an issue filed for someone: filed by the filer for the person, in neutral text", () => {
    renderIssue({
      issue: {
        status: "ready",
        data: issue({ filedFor: { name: "Justin Park" } }),
      },
    });
    const line = byline();
    expect(line).toHaveTextContent(/filed by.*Beta\s*for\s*Justin Park\s*on/);
    const person = within(line).getByText("Justin Park");
    expect(person).toHaveClass("text-foreground");
    expect(person).not.toHaveClass("text-bot");
  });

  test("an issue a person filed for themself reads filed by them, once", () => {
    renderIssue({
      issue: {
        status: "ready",
        data: issue({ creator: maya, filedFor: { name: maya.name } }),
      },
    });
    const line = byline();
    expect(line).toHaveTextContent(/filed by.*Maya Chen\s*on/);
    expect(line).not.toHaveTextContent(/\bfor\s/);
  });

  test("an issue filed for nobody reads filed by its filer alone", () => {
    renderIssue();
    expect(byline()).toHaveTextContent(/filed by.*Beta\s*on/);
    expect(byline()).not.toHaveTextContent(/\bfor\s/);
  });

  test.each([
    ["a todo", () => todo({ filedFor: { name: "Justin Park" } })],
    ["a note", () => note({ filedFor: { name: "Justin Park" } })],
  ])("%s never names who it was filed for", (_, data) => {
    renderIssue({ issue: { status: "ready", data: data() } });
    expect(byline()).not.toHaveTextContent("Justin Park");
  });

  test("an issue a bot filed and the owner accepted as a todo is still filed by it", () => {
    renderIssue({
      issueKey: "TRL-15",
      issue: { status: "ready", data: acceptedAsTodo() },
    });
    expect(byline()).toHaveTextContent(/Todo\s*TRL-15\s*filed by.*Alpha/);
  });

  test("an issue made a note: the byline says Note and filed by, the timeline says issue then Note", () => {
    const base = note();
    const on = {
      product: trail,
      project: null,
      item: {
        key: "TRL-31",
        title: base.title,
        type: "note" as const,
        waitingOn: null,
        ask: null,
        waitingSince: null,
        choices: null,
      },
    };
    renderIssue({
      issueKey: "TRL-31",
      issue: {
        status: "ready",
        data: note({
          timeline: [
            {
              ...on,
              kind: "item_created",
              id: "a",
              createdAt: "2026-11-11T10:20:00.000Z",
              actor: alpha,
              sourceAuthor: null,
              createdAs: "issue",
            },
            {
              ...on,
              kind: "type_changed",
              id: "b",
              createdAt: "2026-11-11T10:25:00.000Z",
              actor: maya,
              from: "issue",
              to: "note",
            },
          ],
        }),
      },
    });
    expect(byline()).toHaveTextContent(/Note\s*TRL-31\s*filed by.*Alpha/);
    const [created, typed] = [
      ...document.querySelectorAll<HTMLElement>("[data-entry-id]"),
    ];
    expect(created).toHaveTextContent("filed this issue");
    expect(typed).toHaveTextContent("changed type from Issue to Note");
  });

  test("with no created entry in the timeline, the byline follows the current type", () => {
    renderIssue({
      issueKey: "TRL-15",
      issue: { status: "ready", data: todo({ timeline: [] }) },
    });
    expect(byline()).toHaveTextContent(/Todo\s*TRL-15\s*planned by.*Alpha/);
  });

  test("an unassigned issue says Unassigned", () => {
    renderIssue({
      issue: { status: "ready", data: issue({ assignee: null }) },
    });
    expect(propertyValue("Assignee")).toHaveTextContent("Unassigned");
  });

  test("a todo never says Unassigned", () => {
    renderIssue({
      issueKey: "TRL-15",
      issue: { status: "ready", data: todo({ assignee: null }) },
    });
    expect(screen.queryByText("Unassigned")).not.toBeInTheDocument();
    cleanup();
    renderIssue({
      issueKey: "TRL-15",
      issue: { status: "ready", data: todo() },
    });
    expect(propertyValue("Assignee")).toHaveTextContent("Alpha");
    expect(screen.queryByText("Unassigned")).not.toBeInTheDocument();
  });
});

describe("projects property", () => {
  test("one row per project, each with the folder glyph, linking to the project", () => {
    renderIssue({
      issue: {
        status: "ready",
        data: issue({ projects: [teamAccess, humanUi] }),
      },
    });
    const rows = within(propertyValue("Projects")).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      "Team access",
      "Human UI launch",
    ]);
    for (const row of rows) {
      expect(row.querySelector("svg")).toHaveClass("lucide-folder");
    }
    expect(
      within(propertyValue("Projects")).getByRole("link", {
        name: "Human UI launch",
      }),
    ).toHaveAttribute("href", "/projects/human-ui");
  });

  test("an item in no project reads None, muted", () => {
    renderIssue();
    const none = within(propertyValue("Projects")).getByText("None");
    expect(none).toHaveClass("text-muted-foreground");
    expect(
      within(propertyValue("Projects")).queryAllByRole("listitem"),
    ).toEqual([]);
  });

  test("the product shows its name and key, linking to the product", () => {
    renderIssue();
    const link = within(propertyValue("Product")).getByRole("link", {
      name: "trail TRL",
    });
    expect(within(link).getByText("TRL")).toHaveClass("font-mono");
  });

  test("the Product and Projects links are 44px tap targets below lg", () => {
    renderIssue({
      issue: { status: "ready", data: issue({ projects: [humanUi] }) },
    });
    for (const link of [
      within(propertyValue("Product")).getByRole("link"),
      within(propertyValue("Projects")).getByRole("link"),
    ]) {
      expect(link).toHaveClass("max-lg:min-h-11");
      expect(link).not.toHaveClass("min-h-11");
    }
  });
});

describe("project and type events", () => {
  test("a todo's first event reads planned this todo, then added this to project", () => {
    renderIssue({
      issueKey: "TRL-15",
      issue: { status: "ready", data: todo() },
    });
    const [created, added] = [
      ...document.querySelectorAll<HTMLElement>("[data-entry-id]"),
    ];
    expect(created).toHaveTextContent("planned this todo");
    expect(added).toHaveTextContent("added this to project Human UI launch");
  });

  test("removed from a project, filed by a person, and a type change read in words", () => {
    const base = issue();
    const on = {
      product: base.product,
      item: {
        key: "TRL-14",
        title: "Team access",
        type: "issue" as const,
        waitingOn: null,
        ask: null,
        waitingSince: null,
        choices: null,
      },
    };
    renderIssue({
      issue: {
        status: "ready",
        data: issue({
          timeline: [
            {
              ...on,
              project: null,
              kind: "item_created",
              id: "a",
              createdAt: "2026-11-09T14:02:00.000Z",
              actor: maya,
              sourceAuthor: null,
              createdAs: "issue",
            },
            {
              ...on,
              project: humanUi,
              kind: "removed_from_project",
              id: "b",
              createdAt: "2026-11-09T14:03:00.000Z",
              actor: maya,
            },
            {
              ...on,
              project: null,
              kind: "type_changed",
              id: "c",
              createdAt: "2026-11-09T14:04:00.000Z",
              actor: maya,
              from: "issue",
              to: "todo",
            },
          ],
        }),
      },
    });
    const [filed, removed, typed] = [
      ...document.querySelectorAll<HTMLElement>("[data-entry-id]"),
    ];
    expect(filed).toHaveTextContent("filed this issue");
    expect(removed).toHaveTextContent(
      "removed this from project Human UI launch",
    );
    expect(typed).toHaveTextContent("changed type from Issue to Todo");
  });

  test("an issue a bot filed and the owner accepted as a todo opens with filed this issue", () => {
    renderIssue({
      issueKey: "TRL-15",
      issue: { status: "ready", data: acceptedAsTodo() },
    });
    const [created] = [
      ...document.querySelectorAll<HTMLElement>("[data-entry-id]"),
    ];
    expect(created).toHaveTextContent("filed this issue");
    expect(created).not.toHaveTextContent("planned");
  });
});

describe("people's controls", () => {
  test("a todo takes a comment and offers no other control", () => {
    renderIssue({
      issueKey: "TRL-15",
      issue: { status: "ready", data: todo() },
    });
    expect(screen.getAllByRole("textbox")).toEqual([
      screen.getByRole("textbox", { name: "Comment" }),
    ]);
    expect(screen.getAllByRole("button")).toEqual([
      screen.getByRole("button", { name: "Comment" }),
    ]);
  });
});

test("the breadcrumb reads Products / product name / key", () => {
  render(
    <IssueBreadcrumb
      issueKey="TRL-14"
      product={{ key: "TRL", name: "trail" }}
    />,
  );
  expect(screen.getByRole("link", { name: "Products" })).toHaveAttribute(
    "href",
    "/products",
  );
  expect(screen.getByRole("link", { name: "trail" })).toHaveAttribute(
    "href",
    "/products/TRL",
  );
  expect(screen.getByText("TRL-14")).toBeInTheDocument();
  for (const link of screen.getAllByRole("link"))
    expect(link).toHaveClass(...focusRing);
});

test("an assignment line shows the assignee's avatar before their name", () => {
  const base = issue();
  renderIssue({
    issue: {
      status: "ready",
      data: issue({
        timeline: [
          {
            product: base.product,
            item: {
              key: "TRL-14",
              title: "Team access",
              type: "issue",
              waitingOn: null,
              ask: null,
              waitingSince: null,
              choices: null,
            },
            project: null,
            kind: "assignee_changed",
            id: "assign",
            createdAt: "2026-11-09T14:03:00.000Z",
            actor: beta,
            from: null,
            to: alpha,
          },
        ],
      }),
    },
  });
  const line = document.querySelector<HTMLElement>('[data-entry-id="assign"]');
  if (!line) throw new Error("no assignment line");
  expect(line).toHaveTextContent("assigned this to A Alpha");
  const avatar = within(line).getByRole("img", { name: "Alpha, bot" });
  const name = within(line).getByText("Alpha");
  expect(
    avatar.compareDocumentPosition(name) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});

test.each(["issue", "todo"] as const)(
  "clearing the assignee of an item says it is a %s",
  (type) => {
    const base = issue();
    renderIssue({
      issue: {
        status: "ready",
        data: issue({
          type,
          timeline: [
            {
              product: base.product,
              item: {
                key: "TRL-14",
                title: "Team access",
                type,
                waitingOn: null,
                ask: null,
                waitingSince: null,
                choices: null,
              },
              project: null,
              kind: "assignee_changed",
              id: "clear",
              createdAt: "2026-11-09T14:03:00.000Z",
              actor: beta,
              from: alpha,
              to: null,
            },
          ],
        }),
      },
    });
    expect(
      document.querySelector<HTMLElement>('[data-entry-id="clear"]'),
    ).toHaveTextContent(`unassigned this ${type}`);
  },
);

describe("notes", () => {
  test("a note's page says Note and Current, has no Assignee, and links the items it is about", () => {
    renderIssue({
      issueKey: "TRL-31",
      issue: { status: "ready", data: note() },
    });
    const properties = screen.getByRole("region", { name: "Properties" });
    expect(within(byline()).getByText("Note")).toBeInTheDocument();
    expect(within(properties).getByText("Current")).toBeInTheDocument();
    expect(within(properties).queryByText("Assignee")).toBeNull();
    expect(screen.getByText("written by")).toBeInTheDocument();
    const about = screen.getByRole("region", { name: "About" });
    const links = within(about).getAllByRole("link");
    expect(links.map((l) => l.getAttribute("href"))).toEqual([
      "/products/TRL/14",
      "/products/TRL/15",
    ]);
    expect(links[0]).toHaveAccessibleName(
      "In progress Issue TRL-14 Team access",
    );
  });

  test("a note's page lists the notes about it beside the items it is about", () => {
    renderIssue({
      issueKey: "TRL-31",
      issue: {
        status: "ready",
        data: note({
          notes: [
            {
              key: "TRL-40",
              title: "A follow-up on this note",
              type: "note",
              status: "current",
            },
          ],
          notesCount: { current: 1, archived: 0 },
        }),
      },
    });
    const notes = screen.getByRole("region", { name: "Notes" });
    expect(within(notes).getByRole("link")).toHaveAccessibleName(
      "TRL-40 A follow-up on this note",
    );
    expect(screen.getByRole("region", { name: "About" })).toBeVisible();
  });

  test("a note about nothing the viewer reaches has no About section", () => {
    renderIssue({
      issueKey: "TRL-31",
      issue: { status: "ready", data: note({ about: [] }) },
    });
    expect(screen.getByRole("region", { name: "Properties" })).toBeVisible();
    expect(screen.queryByRole("region", { name: "About" })).toBeNull();
  });

  test("a person comments on a note: the box is there and Comment sends the trimmed body", async () => {
    const user = userEvent.setup();
    const { props } = renderIssue({
      issueKey: "TRL-31",
      issue: { status: "ready", data: note() },
    });
    await user.type(
      screen.getByRole("textbox", { name: "Comment" }),
      "  Thanks, this saved me an hour  ",
    );
    await user.click(screen.getByRole("button", { name: "Comment" }));
    expect(props.onComment).toHaveBeenCalledWith({
      body: "Thanks, this saved me an hour",
      fileIds: [],
    });
  });

  test("an archived note reads Archived", () => {
    renderIssue({
      issueKey: "TRL-31",
      issue: { status: "ready", data: note({ status: "archived" }) },
    });
    const properties = screen.getByRole("region", { name: "Properties" });
    expect(within(properties).getByText("Archived")).toBeInTheDocument();
  });

  test("its creation reads wrote this note", () => {
    renderIssue({
      issueKey: "TRL-31",
      issue: { status: "ready", data: note() },
    });
    expect(screen.getByText("wrote this note")).toBeInTheDocument();
  });

  test("an item's page lists the notes about it, each a link named by its key and title alone", () => {
    renderIssue({
      issue: {
        status: "ready",
        data: issue({
          notes: [
            {
              key: "TRL-31",
              title: "Why the feed reads newest first",
              type: "note",
              status: "current",
            },
          ],
          notesCount: { current: 1, archived: 0 },
        }),
      },
    });
    const notes = screen.getByRole("region", { name: "Notes" });
    // every note listed is current, under a Notes heading: each link is its key and title
    expect(within(notes).getByRole("link")).toHaveAccessibleName(
      "TRL-31 Why the feed reads newest first",
    );
    expect(within(notes).queryByRole("img")).toBeNull();
    expect(within(notes).queryByText(/archived/i)).toBeNull();
    expect(screen.queryByRole("region", { name: "About" })).toBeNull();
  });

  test("a note's properties have no Priority or Estimate", () => {
    renderIssue({
      issueKey: "TRL-31",
      issue: { status: "ready", data: note() },
    });
    expect(termsOf(propertiesRegion())).toEqual([
      "Status",
      "Labels",
      "Product",
      "Projects",
      "Created",
      "Updated",
    ]);
  });

  test("only archived notes about an item: one plain sentence says none are current and counts the archived", () => {
    renderIssue({
      issue: {
        status: "ready",
        data: issue({ notes: [], notesCount: { current: 0, archived: 2 } }),
      },
    });
    const notes = screen.getByRole("region", { name: "Notes" });
    expect(
      within(notes).getByText("No current notes, 2 archived."),
    ).toBeInTheDocument();
    expect(within(notes).queryByRole("button")).toBeNull();
    expect(within(notes).queryByRole("link")).toBeNull();
    expect(within(notes).queryByRole("list")).toBeNull();
  });

  test("more current notes than the read carries: the rest are a count", () => {
    const shown = Array.from({ length: 50 }, (_, n) => ({
      key: `TRL-${100 + n}`,
      title: `Note ${n}`,
      type: "note" as const,
      status: "current" as const,
    }));
    renderIssue({
      issue: {
        status: "ready",
        data: issue({
          notes: shown,
          notesCount: { current: 53, archived: 1 },
        }),
      },
    });
    const notes = screen.getByRole("region", { name: "Notes" });
    expect(within(notes).getAllByRole("link")).toHaveLength(50);
    expect(
      within(notes).getByText("3 more current notes, 1 archived."),
    ).toBeInTheDocument();
    expect(within(notes).queryByText(/No current notes/)).toBeNull();
  });

  test("every current note listed and one archived: the archived are a count under the list", () => {
    renderIssue({
      issue: {
        status: "ready",
        data: issue({
          notes: [
            {
              key: "TRL-31",
              title: "Why the feed reads newest first",
              type: "note",
              status: "current",
            },
          ],
          notesCount: { current: 1, archived: 1 },
        }),
      },
    });
    const notes = screen.getByRole("region", { name: "Notes" });
    expect(within(notes).getAllByRole("link")).toHaveLength(1);
    expect(within(notes).getByText("1 archived note.")).toBeInTheDocument();
    expect(within(notes).queryByRole("button")).toBeNull();
  });

  test("an item no note is about has no Notes section", () => {
    renderIssue();
    expect(screen.queryByRole("region", { name: "Notes" })).toBeNull();
  });
});

describe("about edits on a note's timeline", () => {
  const aboutChanged = (
    id: string,
    change: {
      added: string[];
      removed: string[];
      others: { from: number; to: number };
    },
  ) => ({
    product: trail,
    project: null,
    item: {
      key: "TRL-31",
      title: "Why the feed reads newest first",
      type: "note" as const,
      waitingOn: null,
      ask: null,
      waitingSince: null,
      choices: null,
    },
    kind: "about_changed" as const,
    id,
    createdAt: "2026-11-09T14:05:00.000Z",
    actor: alpha,
    ...change,
  });
  const line = (id: string) => {
    const found = document.querySelector<HTMLElement>(
      `[data-entry-id="${id}"]`,
    );
    if (!found) throw new Error(`no ${id} line`);
    return found;
  };

  test("added and removed keys read as one sentence, the keys in mono, and an unchanged other-product count says nothing", () => {
    renderIssue({
      issueKey: "TRL-31",
      issue: {
        status: "ready",
        data: note({
          timeline: [
            aboutChanged("both", {
              added: ["TRL-3", "TRL-5"],
              removed: ["TRL-1"],
              others: { from: 1, to: 1 },
            }),
          ],
        }),
      },
    });
    expect(line("both")).toHaveTextContent(
      "changed what this note is about: added TRL-3, TRL-5; removed TRL-1",
    );
    expect(line("both")).not.toHaveTextContent(/other products/);
    for (const key of ["TRL-3", "TRL-5", "TRL-1"])
      expect(within(line("both")).getByText(key)).toHaveClass("font-mono");
  });

  test("other products' items are counted in a plain clause, never named", () => {
    renderIssue({
      issueKey: "TRL-31",
      issue: {
        status: "ready",
        data: note({
          timeline: [
            aboutChanged("gained", {
              added: ["TRL-3"],
              removed: [],
              others: { from: 0, to: 2 },
            }),
            aboutChanged("lost", {
              added: [],
              removed: [],
              others: { from: 1, to: 0 },
            }),
            aboutChanged("moved", {
              added: [],
              removed: ["TRL-1"],
              others: { from: 2, to: 3 },
            }),
          ],
        }),
      },
    });
    expect(line("gained")).toHaveTextContent(
      "changed what this note is about: added TRL-3; added 2 items in other products",
    );
    expect(line("lost")).toHaveTextContent(
      "changed what this note is about: removed 1 item in other products",
    );
    expect(line("moved")).toHaveTextContent(
      "changed what this note is about: removed TRL-1; went from 2 to 3 items in other products",
    );
  });
});

describe("waiting on a person", () => {
  const since = new Date(Date.now() - 2 * 86_400_000 - 60_000).toISOString();
  const ask =
    "Approve the tailored resume and cover letter in the shared folder before Alpha submits.";
  const waitingIssue = (overrides: Parameters<typeof issue>[0] = {}) =>
    issue({
      waitingOn: "Justin",
      ask,
      waitingSince: since,
      choices: null,
      waitingSetBy: alpha,
      ...overrides,
    });
  const ready = (data: ReturnType<typeof issue>) =>
    ({ status: "ready", data }) as const;

  test("a callout under the title says whom, the full ask, who asked, when, and for how long", () => {
    renderIssue({ issue: ready(waitingIssue()) });
    const callout = screen.getByRole("region", { name: "Waiting on Justin" });
    expect(within(callout).getByText(ask)).not.toHaveClass("line-clamp-2");
    expect(callout).toHaveTextContent(
      /Asked by Alpha [A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2} waiting 2 days$/,
    );
    expect(within(callout).getByRole("time")).toHaveAttribute(
      "datetime",
      since,
    );
    expect(
      screen
        .getByRole("heading", { level: 1 })
        .compareDocumentPosition(callout) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  test("the callout is named by its first line, and its hourglass sits in a box one line tall", () => {
    renderIssue({ issue: ready(waitingIssue()) });
    const callout = screen.getByRole("region", { name: "Waiting on Justin" });
    expect(callout).not.toHaveAttribute("aria-label");
    const first = callout.querySelector("p") as HTMLElement;
    expect(callout).toHaveAttribute("aria-labelledby", first.id);
    expect(first).toHaveTextContent("Waiting on Justin");
    const icon = callout.querySelector("svg") as SVGElement;
    expect(icon).not.toHaveClass("mt-0.5");
    expect(icon.parentElement).toHaveClass("h-lh", "items-center");
  });

  test("a long unbroken token in the ask wraps inside the callout and in a quoted ask", async () => {
    const url = `https://github.com/trail/trail/pull/1234/files${"-x".repeat(40)}`;
    const { container } = renderIssue({
      issue: ready(
        waitingIssue({
          ask: `Approve ${url}`,
          timeline: [
            waitEntry("a1", "2026-11-10T09:00:00.000Z", { ask: `See ${url}` }),
            waitEntry("a2", since, { ask: `Approve ${url}` }),
          ],
        }),
      ),
    });
    onTestFinished(await applyCompiledCss(container));
    const callout = screen.getByRole("region", { name: "Waiting on Justin" });
    expect(
      getComputedStyle(within(callout).getByText(`Approve ${url}`))
        .overflowWrap,
    ).toBe("break-word");
    const quoted = within(
      document.querySelector('[data-entry-id="a1"]') as HTMLElement,
    ).getByText(`See ${url}`);
    expect(getComputedStyle(quoted).overflowWrap).toBe("anywhere");
  });

  test("a long unbroken name wraps inside the callout's name line", async () => {
    const waitingOn = `Maximiliana${"-Featherstonehaugh".repeat(8)}`;
    const { container } = renderIssue({
      issue: ready(waitingIssue({ waitingOn })),
    });
    onTestFinished(await applyCompiledCss(container));
    const callout = screen.getByRole("region", {
      name: `Waiting on ${waitingOn}`,
    });
    const nameLine = callout.querySelector("p") as HTMLElement;
    expect(nameLine).toHaveTextContent(`Waiting on ${waitingOn}`);
    expect(getComputedStyle(nameLine).overflowWrap).toBe("break-word");
  });

  test("the rail names whom after Status at lg, and after Priority below", () => {
    renderIssue({
      issue: ready(waitingIssue({ workflowState: "waiting_on" })),
    });
    const props = screen.getByRole("region", { name: "Properties" });
    const terms = [...props.querySelectorAll("dt")];
    const labels = terms.map((dt) => dt.textContent);
    expect(labels.slice(0, 4)).toEqual([
      "Status",
      "Waiting on",
      "Priority",
      "Waiting on",
    ]);
    const [lg, phone] = terms.filter((dt) => dt.textContent === "Waiting on");
    expect(lg?.parentElement).toHaveClass("max-lg:hidden");
    expect(phone?.parentElement).toHaveClass("lg:hidden");
    expect(lg?.nextElementSibling).toHaveTextContent("Justin");
  });

  test("an item waiting on nobody has neither callout nor rail row", () => {
    renderIssue();
    expect(screen.queryByRole("region", { name: /^Waiting on/ })).toBeNull();
    expect(screen.queryByText("Waiting on")).toBeNull();
  });

  test("a note never shows a callout or rail row, whatever it carries", () => {
    renderIssue({
      issueKey: "TRL-31",
      issue: ready(note({ waitingOn: "Justin", ask, waitingSince: since })),
    });
    expect(screen.queryByRole("region", { name: /^Waiting on/ })).toBeNull();
    expect(screen.queryByText("Waiting on")).toBeNull();
  });

  test("the timeline says asked and cleared, and quotes an ask only once it is no longer current", () => {
    const old = "Pick the product that owns search results.";
    renderIssue({
      issue: ready(
        waitingIssue({
          waitingOn: "Maya Chen",
          timeline: [
            waitEntry("a1", "2026-11-10T09:00:00.000Z", { ask: old }),
            waitEntry("c1", "2026-11-10T10:00:00.000Z", {
              kind: "ask_cleared",
              ask: old,
            }),
            waitEntry("a2", since, { waitingOn: "Maya Chen", ask }),
          ],
        }),
      ),
    });
    const line = (id: string) =>
      document.querySelector(`[data-entry-id="${id}"]`) as HTMLElement;
    expect(line("a1")).toHaveTextContent("asked Justin");
    expect(within(line("a1")).getByText(old)).toBeInTheDocument();
    expect(line("c1")).toHaveTextContent("cleared the ask to Justin");
    expect(within(line("c1")).queryByText(old)).toBeNull();
    expect(line("a2")).toHaveTextContent("asked Maya Chen");
    // the ask in force is the callout's, so its own entry doesn't repeat it
    expect(within(line("a2")).queryByText(ask)).toBeNull();
  });

  test("an ask that was replaced is quoted on its entry, even to the same person", () => {
    const first = "Choose the bucket's region.";
    renderIssue({
      issue: ready(
        waitingIssue({
          timeline: [
            waitEntry("a1", "2026-11-10T09:00:00.000Z", { ask: first }),
            waitEntry("a2", since, { ask }),
          ],
        }),
      ),
    });
    const line = (id: string) =>
      document.querySelector(`[data-entry-id="${id}"]`) as HTMLElement;
    expect(within(line("a1")).getByText(first)).toBeInTheDocument();
    expect(within(line("a2")).queryByText(ask)).toBeNull();
  });
});
