import { render, screen, within } from "@testing-library/react";
import { describe, expect, onTestFinished, test } from "vitest";
import { WorkingNow } from "@/components/working-now";
import type { WebActorView, WebWorkingNowView } from "@/lib/api-types";
import { applyCompiledCss } from "@/test/compiled-css";
import { alpha } from "@/test/fixtures";

const bot = (n: number, name = `bot-${n}`): WebActorView => ({
  ...alpha,
  id: `a-bot-${n}`,
  name,
});
/**
 * `count` entries, as the server sends them; `total` defaults to that count. `names`
 * and `keys` replace the first bots' names and item keys.
 */
const view = (
  count: number,
  total = count,
  names: string[] = [],
  keys: string[] = [],
): WebWorkingNowView => ({
  total,
  entries: Array.from({ length: count }, (_, i) => ({
    bot: bot(i + 1, names[i]),
    item: {
      key: keys[i] ?? `TRL-${i + 1}`,
      title: `Item ${i + 1}`,
      waitingOn: null,
    },
    productKey: "TRL",
  })),
});

const strip = () => screen.getByRole("region", { name: "Working now" });
const entryLinks = () => within(strip()).getAllByRole("link");
const moreCounts = () =>
  [...strip().querySelectorAll<HTMLElement>("[data-more-count]")].map(
    (more) => [more.textContent, more.className],
  );

describe("WorkingNow", () => {
  test("renders nothing before the read lands or while total is 0", () => {
    const { container, rerender } = render(
      <WorkingNow workingNow={undefined} />,
    );
    expect(container).toBeEmptyDOMElement();
    rerender(<WorkingNow workingNow={view(0)} />);
    expect(container).toBeEmptyDOMElement();
  });

  test("one bot: the label, then its square teal avatar, its name and the item key, linking to the item", () => {
    render(<WorkingNow workingNow={view(1)} />);
    expect(
      within(strip()).getByRole("heading", { name: "Working now" }),
    ).toBeInTheDocument();
    const [link] = entryLinks();
    expect(link).toHaveAccessibleName("bot-1 TRL-1, Item 1, bot");
    expect(link).toHaveAttribute("href", "/products/TRL/1");
    expect(link).toHaveTextContent("bot-1TRL-1");
    const avatar = within(link as HTMLElement).getByRole("img", {
      name: "bot-1, bot",
    });
    expect(avatar).toHaveClass("rounded-md", "bg-bot-muted", "text-bot");
    expect(moreCounts()).toEqual([]);
  });

  test("the link's name starts with its visible text, name then key (label in name)", () => {
    render(<WorkingNow workingNow={view(1)} />);
    const [link] = entryLinks();
    const visible = [
      within(link as HTMLElement).getByText("bot-1"),
      within(link as HTMLElement).getByText("TRL-1"),
    ]
      .map((part) => part.textContent)
      .join(" ");
    expect(visible).toBe("bot-1 TRL-1");
    expect(link).toHaveAccessibleName(
      expect.stringMatching(/^bot-1 TRL-1, Item 1, bot$/),
    );
  });

  test("the name truncates and the key does not", () => {
    render(<WorkingNow workingNow={view(1)} />);
    const [link] = entryLinks();
    const name = within(link as HTMLElement).getByText("bot-1");
    expect(name).toHaveClass("min-w-0", "truncate");
    expect(within(link as HTMLElement).getByText("TRL-1")).toHaveClass(
      "shrink-0",
      "whitespace-nowrap",
    );
    expect(link).toHaveClass("min-w-0");
    expect(link?.closest("li")).toHaveClass("min-w-0");
  });

  test("the link draws a focus outline", () => {
    render(<WorkingNow workingNow={view(1)} />);
    const [link] = entryLinks();
    expect(link).toHaveClass(
      "focus-visible:outline-2",
      "focus-visible:outline-ring",
    );
    expect(link?.className).not.toMatch(/(?:^| )outline-none(?: |$)/);
  });

  test.each([
    ["two short names and keys", ["alpha", "beta"], ["AB-1", "AB-2"]],
    ["a long first name", ["alpha-relay-service", "beta"], []],
    ["a long key", ["delta", "beta"], ["PLATFORMXX-1234", "AB-2"]],
  ])(
    "below lg exactly one entry shows whatever the names and keys (%s), then +N for the rest of total; four from lg",
    (_, names, keys) => {
      render(<WorkingNow workingNow={view(5, 7, names, keys)} />);
      const items = entryLinks().map((link) => link.closest("li"));
      expect(items).toHaveLength(4);
      expect(items[0]?.className).not.toMatch(/hidden/);
      for (const item of items.slice(1)) {
        expect(item).toHaveClass("max-lg:hidden");
        expect(item?.className).not.toMatch(/(?:^| )lg:hidden/);
      }
      expect(moreCounts()).toEqual([
        ["+6 more", expect.stringMatching(/(?:^| )lg:hidden/)],
        ["+3 more", expect.stringContaining("max-lg:hidden")],
      ]);
    },
  );

  test("two: one below lg with +1, both from lg with no +N", () => {
    render(<WorkingNow workingNow={view(2, 2, ["alpha", "beta"])} />);
    const items = entryLinks().map((link) => link.closest("li"));
    expect(items[0]?.className).not.toMatch(/hidden/);
    expect(items[1]).toHaveClass("max-lg:hidden");
    expect(moreCounts()).toEqual([
      ["+1 more", expect.stringMatching(/(?:^| )lg:hidden/)],
    ]);
  });

  test.each([
    ["a short", "beta"],
    ["a long", "beta-relay-service"],
  ])(
    "a single entry with %s name shows at every width, with +N for the rest of total",
    (_, name) => {
      const { rerender } = render(
        <WorkingNow workingNow={view(1, 3, [name])} />,
      );
      expect(entryLinks()).toHaveLength(1);
      expect(entryLinks()[0]?.closest("li")?.className).not.toMatch(/hidden/);
      expect(moreCounts()).toEqual([
        ["+2 more", expect.stringMatching(/(?:^| )lg:hidden/)],
        ["+2 more", expect.stringContaining("max-lg:hidden")],
      ]);
      rerender(<WorkingNow workingNow={view(1, 1, [name])} />);
      expect(moreCounts()).toEqual([]);
    },
  );

  test("+N counts from total, past the 12 entries the server sends", () => {
    render(<WorkingNow workingNow={view(12, 30)} />);
    expect(entryLinks()).toHaveLength(4);
    expect(within(strip()).queryByText("TRL-5")).toBeNull();
    expect(moreCounts()).toEqual([
      ["+29 more", expect.stringMatching(/(?:^| )lg:hidden/)],
      ["+26 more", expect.stringContaining("max-lg:hidden")],
    ]);
  });

  test("a long key: the name truncates, the key stays whole, +N never shrinks, and nothing clips the link's focus ring", async () => {
    const { container } = render(
      <WorkingNow
        workingNow={view(2, 2, ["delta-relay", "beta"], ["PLATFORMXX-1234"])}
      />,
    );
    onTestFinished(await applyCompiledCss(container));
    const [link] = entryLinks() as [HTMLElement];
    const name = getComputedStyle(within(link).getByText("delta-relay"));
    expect(name.minWidth).toBe("0px");
    expect(name.overflow).toBe("hidden");
    expect(name.textOverflow).toBe("ellipsis");
    expect(name.whiteSpace).toBe("nowrap");
    const key = getComputedStyle(within(link).getByText("PLATFORMXX-1234"));
    expect(key.flexShrink).toBe("0");
    expect(key.whiteSpace).toBe("nowrap");
    const [more] = strip().querySelectorAll("[data-more-count]");
    expect(getComputedStyle(more as Element).flexShrink).toBe("0");

    // every flex box from the section down to the name may shrink below its content
    const chain: string[] = [];
    const clipping: string[] = [];
    for (let at: Element | null = link; at; at = at.parentElement) {
      const style = getComputedStyle(at);
      if (style.minWidth !== "0px") chain.push(`<${at.localName}>`);
      if (at !== link && style.overflow !== "visible") {
        clipping.push(`<${at.localName} class="${at.className}">`);
      }
      if (at === strip()) break;
    }
    expect(chain).toEqual([]);
    expect(clipping).toEqual([]);
    expect(getComputedStyle(strip()).maxWidth).toBe("100%");
  });
});

describe("an item waiting on someone", () => {
  test("adds an hourglass after the key, and the link names whom it waits on", () => {
    const working = view(2);
    const [first, second] = working.entries as [
      WebWorkingNowView["entries"][number],
      WebWorkingNowView["entries"][number],
    ];
    render(
      <WorkingNow
        workingNow={{
          ...working,
          entries: [
            { ...first, item: { ...first.item, waitingOn: "Justin" } },
            second,
          ],
        }}
      />,
    );
    const [waiting, other] = entryLinks() as [HTMLElement, HTMLElement];
    expect(waiting).toHaveAccessibleName(
      "bot-1 TRL-1, Item 1, bot, waiting on Justin",
    );
    const glyph = waiting.querySelector("svg.text-warning");
    expect(glyph).toHaveAttribute("aria-hidden", "true");
    expect(glyph?.previousElementSibling).toHaveTextContent("TRL-1");
    expect(other).toHaveAccessibleName("bot-2 TRL-2, Item 2, bot");
    expect(other.querySelector("svg.text-warning")).toBeNull();
  });
});
