import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test } from "vitest";
import { Markdown } from "@/components/markdown";
import type { WebMentionsView } from "@/lib/api-types";
import { cutTitle } from "@/lib/text-tags";

function renderMarkdown(source: string) {
  return render(<Markdown>{source}</Markdown>).container;
}

describe("Markdown", () => {
  test("renders GFM: headings, lists, inline code and tables", () => {
    const container = renderMarkdown(
      "### Scope\n\n- one `project_member`\n- two\n\n| a | b |\n| - | - |\n| 1 | 2 |",
    );
    expect(screen.getByRole("heading", { name: "Scope" })).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(container.querySelector("code")).toHaveTextContent("project_member");
    expect(screen.getByRole("table")).toBeInTheDocument();
  });

  test("headings sit below the page's own: # is h3, every deeper level h4", () => {
    renderMarkdown("# Summary\n\n## Scope\n\n###### Notes");
    expect(screen.getByRole("heading", { name: "Summary" })).toHaveProperty(
      "tagName",
      "H3",
    );
    expect(screen.getByRole("heading", { name: "Scope" })).toHaveProperty(
      "tagName",
      "H4",
    );
    expect(screen.getByRole("heading", { name: "Notes" })).toHaveProperty(
      "tagName",
      "H4",
    );
    expect(screen.queryByRole("heading", { level: 1 })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 2 })).not.toBeInTheDocument();
  });

  test("raw HTML never becomes elements, script included", () => {
    const container = renderMarkdown(
      'Hello <b>bold</b>\n\n<script>alert(1)</script>\n\n<img src="x" onerror="alert(1)">',
    );
    expect(container.querySelector("script, b, img, [onerror]")).toBeNull();
    // the markup shows as the literal text it is; it is not dropped
    expect(container).toHaveTextContent("<b>bold</b>");
    expect(container).toHaveTextContent("<script>alert(1)</script>");
  });

  test("links keep http, https and mailto, and open with noopener noreferrer", () => {
    renderMarkdown(
      "[web](https://example.com) [plain](http://example.com) [mail](mailto:a@example.com)",
    );
    for (const name of ["web", "plain", "mail"]) {
      const link = screen.getByRole("link", { name });
      expect(link).toHaveAttribute("rel", "noopener noreferrer");
      expect(link).toHaveAttribute("target", "_blank");
    }
    expect(screen.getByRole("link", { name: "mail" })).toHaveAttribute(
      "href",
      "mailto:a@example.com",
    );
  });

  test("any other scheme, or a relative path, is text rather than a link", () => {
    renderMarkdown(
      "[js](javascript:alert(1)) [data](data:text/html,hi) [rel](/people) [vb](vbscript:x)",
    );
    expect(screen.queryAllByRole("link")).toEqual([]);
    expect(screen.getByText("js")).toBeInTheDocument();
  });

  test("images are not rendered", () => {
    const container = renderMarkdown(
      "Before ![logo](https://example.com/logo.png) after",
    );
    expect(container.querySelector("img")).toBeNull();
    // the text around it survives, so the missing img is not a vanished paragraph
    expect(container).toHaveTextContent("Before after");
  });
});

describe("tags", () => {
  const crates =
    "Crates moved between sheds are counted twice when two pickers scan the same label within a minute";
  const mentions: WebMentionsView = {
    bots: [
      { name: "Scout", id: "bot-scout" },
      { name: "Scout Two", id: "bot-two" },
    ],
    items: [
      {
        ref: "ORC-214",
        key: "ORC-214",
        title: crates,
        type: "issue",
        status: "in_progress",
      },
      {
        ref: "OLD-9",
        key: "ORC-9",
        title: "Print labels",
        type: "todo",
        status: "done",
      },
      {
        ref: "ORC-9",
        key: "ORC-9",
        title: "Print labels",
        type: "todo",
        status: "done",
      },
      {
        ref: "ORC-231",
        key: "ORC-231",
        title: "This page",
        type: "issue",
        status: "open",
      },
    ],
  };
  const renderTagged = (source: string, named = mentions) =>
    render(
      <Markdown tags={{ mentions: named, ownKey: "ORC-231" }}>
        {source}
      </Markdown>,
    ).container;
  const links = () =>
    screen.queryAllByRole("link").map((link) => link.textContent);

  test("a bot reads in its own spelling and leads to its page, an item leads to its page", () => {
    const container = renderTagged(
      "@scout two: see @orc-9, (ORC-9) and **@SCOUT**.",
    );
    expect(container).toHaveTextContent(
      "@Scout Two: see ORC-9 Print labels, (ORC-9) and @Scout.",
    );
    expect(screen.getByRole("link", { name: "@Scout Two" })).toHaveAttribute(
      "href",
      "/people/bots/bot-two",
    );
    expect(
      screen.getAllByRole("link", { name: "ORC-9, Done, Print labels" })[0],
    ).toHaveAttribute("href", "/products/ORC/9");
  });

  test("for someone who can't open a bot's page, its tag is not a link", () => {
    renderTagged("Ask @scout", {
      bots: [{ name: "Scout", id: null }],
      items: [],
    });
    expect(screen.getByText("@Scout")).toBeInTheDocument();
    expect(links()).toEqual([]);
  });

  test("a long title is cut at a word, and the link's name has the whole of it", () => {
    renderTagged("See ORC-214.");
    const link = screen.getByRole("link", {
      name: `ORC-214, In progress, ${crates}`,
    });
    expect(link).toHaveTextContent(
      /^ORC-214 Crates moved between sheds are counted twice…$/,
    );
  });

  test("an item's title shows once in a text, whichever of its keys names it, and never on its own page", () => {
    renderTagged("OLD-9 then ORC-9 then OLD-9. ORC-231 is this one.");
    expect(links()).toEqual([
      "ORC-9 Print labels",
      "ORC-9",
      "ORC-9",
      "ORC-231",
    ]);
  });

  test("code, addresses, links and longer words stay as typed", () => {
    const source = [
      "`@Scout ORC-9` a@Scout.example xORC-9 ORC-9-fix ORC-77",
      "```\n@Scout ORC-9\n```",
      "[@Scout ORC-9](https://example.com) https://example.com/ORC-9 example.com/ORC-9",
      "_@Scout_ foo_@Scout",
    ].join("\n\n");
    const container = renderTagged(source);
    expect(links()).toEqual([
      "a@Scout.example",
      "@Scout ORC-9",
      "https://example.com/ORC-9",
    ]);
    expect(container).toHaveTextContent("xORC-9 ORC-9-fix ORC-77");
    expect(container).not.toHaveTextContent("Print labels");
  });

  test("HTML shown as text names bots and items as other text does", () => {
    renderTagged("<div>@Scout has ORC-9</div>");
    expect(links()).toEqual(["@Scout", "ORC-9 Print labels"]);
  });

  test("a cut title shows whole on keyboard focus, and Escape closes it", async () => {
    const user = userEvent.setup();
    renderTagged("See ORC-214 and ORC-9.");
    await user.tab();
    expect(await screen.findByText(crates)).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByText(crates)).not.toBeInTheDocument(),
    );
    // nothing to add to a title that is all there
    await user.tab();
    expect(screen.getAllByText("Print labels")).toHaveLength(1);
  });

  test("a key named again, drawn without its title, shows the whole title on keyboard focus", async () => {
    const user = userEvent.setup();
    renderTagged("ORC-9, then ORC-9.");
    await user.tab();
    await user.tab();
    expect(
      screen.getAllByRole("link", { name: "ORC-9, Done, Print labels" })[1],
    ).toHaveFocus();
    // the first link's words, and now the card's
    await waitFor(() =>
      expect(screen.getAllByText("Print labels")).toHaveLength(2),
    );
  });
});

test("a title is cut between words, without the mark it would end on, or inside a word too long", () => {
  const of = (n: number) => "a".repeat(n);
  expect(cutTitle(of(48))).toBe(of(48));
  expect(cutTitle(of(49))).toBe(`${of(48)}…`);
  expect(cutTitle(`${of(48)} more`)).toBe(`${of(48)}…`);
  expect(cutTitle(`${of(30)}, (${of(30)}`)).toBe(`${of(30)}…`);
});
