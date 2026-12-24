import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import {
  FilterEmpty,
  GroupHeading,
  type ItemFilters,
  ItemRows,
  ItemTable,
} from "@/components/item-list";
import type { WebItemRowView } from "@/lib/api-types";
import { applyCompiledCss } from "@/test/compiled-css";
import { issueRow, noteRow, trail } from "@/test/fixtures";

function renderEmpty(filters: ItemFilters, waitingOn: string | null = null) {
  const onShowAll = vi.fn();
  render(
    <FilterEmpty
      filters={filters}
      waitingOn={waitingOn}
      onShowAll={onShowAll}
    />,
  );
  return onShowAll;
}

describe("FilterEmpty", () => {
  // notes sit below the All list, so "items" would deny the notes on screen
  test("All with a status names issues and todos, not items", () => {
    renderEmpty({ type: null, status: "open" });
    expect(
      screen.getByRole("heading", { name: "No issues or todos are open" }),
    ).toBeInTheDocument();
  });

  test("All without a status names issues and todos, not items", () => {
    renderEmpty({ type: null, status: null });
    expect(
      screen.getByRole("heading", { name: "No issues or todos yet" }),
    ).toBeInTheDocument();
  });

  test.each([
    ["issue", "No issues are done"],
    ["todo", "No todos are done"],
  ] as const)("a %s filter keeps its own noun", (type, name) => {
    renderEmpty({ type, status: "done" });
    expect(screen.getByRole("heading", { name })).toBeInTheDocument();
  });

  test("under a waiting-on filter it names the person", () => {
    renderEmpty({ type: null, status: "open" }, "Justin");
    expect(
      screen.getByRole("heading", { name: "No items are waiting on Justin" }),
    ).toBeInTheDocument();
  });

  test("Show all calls back", async () => {
    const onShowAll = renderEmpty({ type: null, status: "open" });
    await userEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(onShowAll).toHaveBeenCalledOnce();
  });
});

describe("GroupHeading", () => {
  test.each([
    [1, "trail TRL 1 issue or todo"],
    [8, "trail TRL 8 issues and todos"],
  ])("%i under All names issues and todos, not items", (count, text) => {
    const { container } = render(
      <GroupHeading product={trail} count={count} type={null} />,
    );
    expect(container).toHaveTextContent(text);
  });

  test.each([
    ["issue", 1, "trail TRL 1 issue"],
    ["issue", 8, "trail TRL 8 issues"],
    ["todo", 1, "trail TRL 1 todo"],
    ["todo", 8, "trail TRL 8 todos"],
    ["note", 1, "trail TRL 1 note"],
    ["note", 8, "trail TRL 8 notes"],
  ] as const)("a %s filter names its own type, %i", (type, count, text) => {
    const { container } = render(
      <GroupHeading product={trail} count={count} type={type} />,
    );
    // exact: "8 issues" alone would also match "8 issues and todos"
    expect(container.textContent?.replace(/\s+/g, " ").trim()).toBe(text);
  });
});

describe("waiting items in the lists", () => {
  const now = new Date("2026-11-11T12:00:00.000Z");
  const waiting = issueRow({
    key: "TRL-67",
    title: "Rotate the bot keys",
    status: "in_progress",
    waitingOn: "Justin",
    ask: "Confirm the new key reached the Fly secrets, then say go.",
    waitingSince: "2026-11-10T12:00:00.000Z",
    choices: null,
  });
  // a note never waits, whatever a row carries
  const note = noteRow({ waitingOn: "Justin", ask: "Read this" });

  function renderLists(items: WebItemRowView[]) {
    const groups = [{ product: null, count: items.length, items }];
    return render(
      <>
        <ItemTable groups={groups} type={null} labels={false} now={now} />
        <ItemRows groups={groups} type={null} now={now} />
      </>,
    );
  }
  const tableRow = (key: string) => {
    const row = screen
      .getByRole("table")
      .querySelector<HTMLElement>(`[data-item-key="${key}"]`);
    if (!row) throw new Error(`no ${key} row`);
    return row;
  };
  // the 375 rows are display: none once the compiled CSS applies, so found by key
  const phoneLink = (key: string) => {
    const link = document.querySelector<HTMLElement>(
      `li[data-item-key="${key}"] a`,
    );
    if (!link) throw new Error(`no ${key} phone row`);
    return link;
  };

  test("the table's title cell carries the marker after the title, then the ask", () => {
    renderLists([waiting]);
    const cell = within(tableRow("TRL-67"))
      .getByRole("link", { name: "TRL-67 Rotate the bot keys" })
      .closest("td") as HTMLElement;
    expect(cell.textContent).toBe(
      "Rotate the bot keysWaiting on JustinConfirm the new key reached the Fly secrets, then say go.",
    );
    // in progress and waiting: both show
    expect(
      within(tableRow("TRL-67")).getByRole("img", { name: "In progress" }),
    ).toBeInTheDocument();
    expect(within(cell).getByText(/^Confirm/)).toHaveClass("line-clamp-2");
  });

  test("a phone row says whom it waits on in its description, and the ask under it", () => {
    renderLists([waiting]);
    const link = phoneLink("TRL-67");
    expect(link).toHaveAccessibleDescription(/Waiting on Justin/);
    expect(within(link).getByText(/^Confirm/)).toHaveClass("line-clamp-2");
  });

  test("a phone row's description points only at ids that exist: a waiting row's three, a plain row's two", () => {
    renderLists([waiting, issueRow({ key: "TRL-68" })]);
    const describedBy = (key: string) => {
      const ids = phoneLink(key).getAttribute("aria-describedby");
      if (ids === null) throw new Error(`${key} has no aria-describedby`);
      return ids.split(" ");
    };
    for (const key of ["TRL-67", "TRL-68"]) {
      for (const id of describedBy(key))
        expect(document.getElementById(id)).not.toBeNull();
    }
    expect(describedBy("TRL-67")).toHaveLength(3);
    expect(describedBy("TRL-68")).toHaveLength(2);
  });

  test("a long unbroken token in an ask wraps within its two lines instead of running past the row", async () => {
    const ask = `Approve https://github.com/trail/trail/pull/1234/files${"-x".repeat(40)}`;
    const { container } = renderLists([{ ...waiting, ask }]);
    onTestFinished(await applyCompiledCss(container));
    for (const shown of screen.getAllByText(ask)) {
      expect(shown).toHaveClass("line-clamp-2");
      expect(getComputedStyle(shown).overflowWrap).toBe("break-word");
    }
  });

  test("a note never shows the marker or an ask", () => {
    renderLists([note]);
    expect(document.querySelector("[data-waiting-mark]")).toBeNull();
    expect(screen.queryByText("Read this")).toBeNull();
  });

  test("a parked row says until when, and one that also waits on someone names the person instead", () => {
    const year = new Date().getFullYear();
    const parkedUntil = new Date(year, 11, 26, 9).toISOString();
    renderLists([
      issueRow({ key: "TRL-68", title: "Check the price", parkedUntil }),
      { ...waiting, parkedUntil },
    ]);
    expect(tableRow("TRL-68")).toHaveTextContent("Parked until Dec 26, 09:00");
    expect(phoneLink("TRL-68")).toHaveAccessibleDescription(
      /Parked until Dec 26, 09:00/,
    );
    expect(tableRow("TRL-67")).toHaveTextContent("Waiting on Justin");
    expect(tableRow("TRL-67")).not.toHaveTextContent("Parked");
    expect(phoneLink("TRL-67")).not.toHaveAccessibleDescription(/Parked/);
  });

  test("a row waiting on nobody has no marker", () => {
    renderLists([issueRow()]);
    expect(document.querySelector("[data-waiting-mark]")).toBeNull();
  });

  test("at 1440 a long name can take at most half the title cell, so the title keeps the rest", async () => {
    const { container } = renderLists([
      {
        ...waiting,
        waitingOn:
          "Maximiliana Featherstonehaugh-Smythe of the Northern Release Desk",
      },
    ]);
    onTestFinished(await applyCompiledCss(container));
    const mark = tableRow("TRL-67").querySelector(
      "[data-waiting-mark]",
    ) as HTMLElement;
    expect(getComputedStyle(mark).maxWidth).toBe("50%");
    const title = getComputedStyle(
      within(tableRow("TRL-67")).getByRole("link"),
    );
    expect(title.minWidth).toBe("0px");
    expect(title.textOverflow).toBe("ellipsis");
  });

  test("at 375 a long name truncates inside the marker and the meta line wraps, so nothing runs past the screen", async () => {
    const { container } = renderLists([
      { ...waiting, waitingOn: "Maximiliana Featherstonehaugh-Smythe" },
    ]);
    onTestFinished(await applyCompiledCss(container));
    const link = phoneLink("TRL-67");
    const mark = link.querySelector("[data-waiting-mark]") as HTMLElement;
    expect(getComputedStyle(mark).maxWidth).toBe("100%");
    expect(getComputedStyle(mark).whiteSpace).toBe("nowrap");
    const name = getComputedStyle(
      within(mark).getByText("Maximiliana Featherstonehaugh-Smythe"),
    );
    expect(name.minWidth).toBe("0px");
    expect(name.textOverflow).toBe("ellipsis");
    // the marker sits in the meta's `contents` span, so its line is the one above
    const line = mark.parentElement?.parentElement as Element;
    expect(getComputedStyle(line).flexWrap).toBe("wrap");
  });
});
