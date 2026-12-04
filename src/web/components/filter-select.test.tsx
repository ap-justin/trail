import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FolderIcon } from "lucide-react";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import {
  FilterSelect,
  FiltersSheet,
  WaitingOnSelect,
} from "@/components/filter-select";
import { applyCompiledCss } from "@/test/compiled-css";

const options = [
  {
    value: "a",
    label: "Alpha",
    before: <i data-testid="before-a">B</i>,
    after: <b data-testid="after-a">Lead</b>,
  },
  { value: "b", label: "Beta" },
];

function renderSelect(
  props: Partial<Parameters<typeof FilterSelect<string>>[0]> = {},
) {
  const onChange = vi.fn();
  render(
    <FilterSelect
      label="Filter by bot"
      allLabel="All bots"
      icon={FolderIcon}
      options={options}
      value={null}
      onChange={onChange}
      {...props}
    />,
  );
  return onChange;
}

describe("FilterSelect as a chip", () => {
  test("is named by label and shows the All label until something is chosen", () => {
    renderSelect();
    expect(
      screen.getByRole("combobox", { name: "Filter by bot" }),
    ).toHaveTextContent("All bots");
  });

  test("shows the chosen label alone, without the option's before slot", () => {
    renderSelect({ value: "a" });
    const chip = screen.getByRole("combobox", { name: "Filter by bot" });
    expect(chip).toHaveTextContent("Alpha");
    expect(within(chip).queryByTestId("before-a")).toBeNull();
  });

  test.each([
    ["nothing chosen", null],
    ["something chosen", "a"],
  ])(
    "without a lead, with %s, the chip keeps its width so a narrow row wraps it rather than clipping it",
    async (_, value) => {
      const { container } = render(
        <FilterSelect
          label="Filter by bot"
          allLabel="All bots"
          icon={FolderIcon}
          options={options}
          value={value}
          onChange={vi.fn()}
        />,
      );
      onTestFinished(await applyCompiledCss(container));
      const chip = screen.getByRole("combobox", { name: "Filter by bot" });
      expect(getComputedStyle(chip).flexShrink).toBe("0");
    },
  );

  test("without a lead, a long chosen name truncates at a cap, so the whole chip still fits a row", async () => {
    const long =
      "Release coordination bot for the northern desk, nightly builds and staged rollouts";
    const { container } = render(
      <FilterSelect
        label="Filter by bot"
        allLabel="All bots"
        icon={FolderIcon}
        options={[{ value: "long", label: long }]}
        value="long"
        onChange={vi.fn()}
      />,
    );
    onTestFinished(await applyCompiledCss(container));
    const chip = screen.getByRole("combobox", { name: "Filter by bot" });
    const shown = within(chip).getByText(long);
    expect(shown).toHaveClass("max-w-48");
    expect(getComputedStyle(shown).minWidth).toBe("0px");
    expect(getComputedStyle(shown).textOverflow).toBe("ellipsis");
  });

  test("a value gone from the options reads as the All label", () => {
    renderSelect({ value: "gone" });
    expect(
      screen.getByRole("combobox", { name: "Filter by bot" }),
    ).toHaveTextContent("All bots");
  });

  test("the menu lists All first, flanks a label with its before and after, and picking All reports null", async () => {
    const user = userEvent.setup();
    const onChange = renderSelect({ value: "a" });
    await user.click(screen.getByRole("combobox"));
    const listed = await screen.findAllByRole("option");
    expect(listed.map((o) => o.textContent)).toEqual([
      "All bots",
      "B AlphaLead",
      "Beta",
    ]);
    expect(listed[1]).toHaveAttribute("aria-selected", "true");
    expect(listed[0]).toHaveAttribute("aria-selected", "false");
    await user.click(listed[0] as HTMLElement);
    expect(onChange).toHaveBeenCalledWith(null, expect.anything());
  });
});

describe("WaitingOnSelect as a chip", () => {
  const name = "Maximiliana Featherstonehaugh-Smythe of the Northern Desk";

  test("a long name truncates inside a capped chip, and Waiting on stays whole before it", async () => {
    const { container } = render(
      <WaitingOnSelect
        options={[{ name, count: 2 }]}
        value={name}
        onChange={vi.fn()}
      />,
    );
    onTestFinished(await applyCompiledCss(container));
    const chip = screen.getByRole("combobox", { name: "Filter by waiting on" });
    expect(chip).toHaveTextContent(`Waiting on ${name}`);
    // the chip gives way in a row too narrow for it, and only the name inside it does:
    // SelectValue is overflow:hidden, so it shrinks to nothing, and the lead is outside it
    expect(getComputedStyle(chip).minWidth).toBe("0px");
    const value = chip.querySelector(
      '[data-slot="select-value"]',
    ) as HTMLElement;
    expect(getComputedStyle(value).overflow).toBe("hidden");
    const lead = within(chip).getByText("Waiting on");
    expect(value).not.toContainElement(lead);
    expect(getComputedStyle(lead).flexShrink).toBe("0");
    const shown = within(chip).getByText(name);
    expect(shown).toHaveClass("max-w-48");
    expect(getComputedStyle(shown).minWidth).toBe("0px");
    expect(getComputedStyle(shown).textOverflow).toBe("ellipsis");
  });

  test("with nobody chosen it reads Waiting on alone, and keeps its width so a narrow row wraps it rather than clipping it", async () => {
    const { container } = render(
      <WaitingOnSelect
        options={[{ name, count: 2 }]}
        value={null}
        onChange={vi.fn()}
      />,
    );
    const chip = screen.getByRole("combobox", { name: "Filter by waiting on" });
    expect(chip).toHaveTextContent("Waiting on");
    expect(chip).not.toHaveTextContent(name);
    onTestFinished(await applyCompiledCss(container));
    expect(getComputedStyle(chip).flexShrink).toBe("0");
  });

  // WaitingOnSelect itself keeps a name no longer listed (it adds it as an option), so the
  // value-gone state is FilterSelect's own, reached with a chipLead
  test("a chipLead chip whose value is gone from the options reads as the All label, with no lead and its width kept", async () => {
    const { container } = render(
      <FilterSelect
        label="Filter by waiting on"
        allLabel="Waiting on"
        chipLead="Waiting on"
        icon={FolderIcon}
        options={options}
        value="gone"
        onChange={vi.fn()}
      />,
    );
    onTestFinished(await applyCompiledCss(container));
    const chip = screen.getByRole("combobox", { name: "Filter by waiting on" });
    expect(chip.textContent).toBe("Waiting on▼");
    expect(within(chip).getAllByText("Waiting on")).toHaveLength(1);
    expect(getComputedStyle(chip).flexShrink).toBe("0");
  });
});

describe("FilterSelect with a fieldLabel", () => {
  test("the word names the trigger, and the chosen option's before sits beside its label", () => {
    renderSelect({ fieldLabel: "Bot", value: "a" });
    const field = screen.getByRole("combobox", { name: "Bot" });
    expect(within(field).getByTestId("before-a")).toBeInTheDocument();
    expect(field).toHaveTextContent("Alpha");
    expect(within(field).queryByTestId("after-a")).toBeNull();
  });

  test("nothing chosen, or a value gone from the options, reads as the All label", () => {
    renderSelect({ fieldLabel: "Bot", value: "gone" });
    expect(screen.getByRole("combobox", { name: "Bot" })).toHaveTextContent(
      "All bots",
    );
  });

  test("choosing an option reports its value", async () => {
    const user = userEvent.setup();
    const onChange = renderSelect({ fieldLabel: "Bot" });
    await user.click(screen.getByRole("combobox", { name: "Bot" }));
    await user.click(await screen.findByRole("option", { name: "Beta" }));
    expect(onChange).toHaveBeenCalledWith("b", expect.anything());
  });
});

describe("FiltersSheet", () => {
  test("the button counts filters in force, and says nothing at zero", () => {
    const { rerender } = render(
      <FiltersSheet activeCount={0} doneLabel="Show events">
        x
      </FiltersSheet>,
    );
    expect(screen.getByRole("button", { name: "Filters" })).toBeInTheDocument();
    rerender(
      <FiltersSheet activeCount={3} doneLabel="Show events">
        x
      </FiltersSheet>,
    );
    expect(
      screen.getByRole("button", { name: "Filters 3 in use" }),
    ).toBeInTheDocument();
  });
});
