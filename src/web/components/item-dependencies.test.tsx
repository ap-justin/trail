import { render, screen, within } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { ItemDependencies } from "@/components/item-dependencies";
import type { WebItemView } from "@/lib/api-types";
import { issue } from "@/test/fixtures";

type Dependency = WebItemView["blocks"][number];

const dependency = (overrides: Partial<Dependency> = {}): Dependency => ({
  key: "TRL-20",
  title: "Store the step order",
  type: "todo",
  status: "open",
  product: "TRL",
  workflowState: "ready",
  ...overrides,
});

const finished = dependency({
  key: "TRL-21",
  title: "Name the states",
  status: "done",
  workflowState: "done",
});
const unfinished = dependency({ status: "triage", workflowState: "triage" });
const waiting = dependency({
  key: "DOC-8",
  title: "Write the guide",
  product: "DOC",
  workflowState: "waiting_on",
});

function renderDependencies(overrides: Partial<WebItemView>) {
  return render(<ItemDependencies item={issue(overrides)} />);
}

const groups = () =>
  screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent);
const rowsOf = (group: string) =>
  within(screen.getByRole("region", { name: group }))
    .getAllByRole("listitem")
    .map((li) => li.textContent);

describe("an item's dependencies", () => {
  test("what blocks it, what it came after and what it unlocks, each a link to its item", () => {
    renderDependencies({
      dependsOn: [finished, unfinished],
      blockedBy: [unfinished],
      blocks: [waiting],
    });
    expect(groups()).toEqual(["Blocked by", "After", "Unlocks"]);
    // a prerequisite by its status, one in triage reading Open; what waits, by its state
    expect(rowsOf("Blocked by")).toEqual(["Store the step order Open TRL-20"]);
    expect(rowsOf("After")).toEqual(["Name the states Done TRL-21"]);
    expect(rowsOf("Unlocks")).toEqual(["Write the guide Waiting DOC-8"]);
    expect(
      screen.getByRole("link", { name: "DOC-8 Write the guide" }),
    ).toHaveAttribute("href", "/products/DOC/8");
  });

  test("blockers the viewer can't see are counted, and nothing more, under Blocked by", () => {
    renderDependencies({ hiddenBlockers: 2 });
    expect(groups()).toEqual(["Blocked by"]);
    expect(rowsOf("Blocked by")).toEqual(["2 items in hidden products"]);
    expect(screen.queryByRole("link")).toBeNull();
  });

  test.each(["done", "canceled"] as const)(
    "a %s item is blocked by nothing: every prerequisite is under After, hidden ones unmentioned",
    (status) => {
      renderDependencies({
        status,
        workflowState: status,
        dependsOn: [finished, unfinished],
        blockedBy: [unfinished],
        hiddenBlockers: 1,
      });
      expect(groups()).toEqual(["After"]);
      expect(rowsOf("After")).toHaveLength(2);
      expect(screen.queryByText(/hidden/)).toBeNull();
    },
  );

  test("no section without a dependency, or with only hidden ones behind a finished item", () => {
    const { container, unmount } = renderDependencies({});
    expect(container).toBeEmptyDOMElement();
    unmount();
    expect(
      renderDependencies({ status: "done", hiddenBlockers: 1 }).container,
    ).toBeEmptyDOMElement();
  });
});
