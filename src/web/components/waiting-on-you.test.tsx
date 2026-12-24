import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test } from "vitest";
import { WAITING_ON_YOU_CAP, WaitingOnYou } from "@/components/waiting-on-you";
import type { WebWaitingOnYouView } from "@/lib/api-types";
import { alpha, beta, noAnswers, trail } from "@/test/fixtures";

const now = new Date("2026-11-11T12:00:00.000Z");
const hoursAgo = (h: number) =>
  new Date(now.getTime() - h * 3_600_000).toISOString();
const jobSearch = { key: "JOB", name: "Job search" };

type WaitingItem = WebWaitingOnYouView["groups"][number]["items"][number];

const waiting = (
  key: string,
  hours: number,
  overrides: Partial<WaitingItem> = {},
): WaitingItem => ({
  key,
  title: `Title of ${key}`,
  type: "todo",
  product: key.startsWith("JOB") ? jobSearch : trail,
  waitingOn: "Justin",
  ask: `The ask on ${key}`,
  waitingSince: hoursAgo(hours),
  choices: null,
  waitingSetBy: alpha,
  ...overrides,
});

/** trail's one item, then Job search's `jobCount`, as the server orders them. */
function viewOf(jobCount: number): WebWaitingOnYouView {
  const jobs = Array.from({ length: jobCount }, (_, i) =>
    waiting(`JOB-${i + 1}`, jobCount - i),
  );
  return {
    total: 1 + jobCount,
    groups: [
      { product: trail, items: [waiting("TRL-67", 72)] },
      { product: jobSearch, items: jobs },
    ],
  };
}

const section = () => screen.getByRole("region", { name: /^Waiting on you/ });
const shownKeys = () =>
  [...section().querySelectorAll<HTMLElement>("[data-item-key]")].map(
    (row) => row.dataset.itemKey,
  );

describe("Waiting on you", () => {
  test.each([
    ["the view hasn't answered", undefined],
    ["nothing waits on the viewer", { total: 0, groups: [] }],
  ])("draws nothing when %s", (_, view) => {
    const { container } = render(
      <WaitingOnYou answers={noAnswers} waitingOnYou={view} now={now} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  test("heads with the full count, then each product with its own", () => {
    render(
      <WaitingOnYou answers={noAnswers} waitingOnYou={viewOf(3)} now={now} />,
    );
    expect(
      within(section()).getByRole("heading", { level: 2 }),
    ).toHaveTextContent("Waiting on you 4");
    expect(
      within(section())
        .getAllByRole("heading", { level: 3 })
        .map((h) => h.textContent?.replace(/\s+/g, " ").trim()),
    ).toEqual(["trail TRL 1 item", "Job search JOB 3 items"]);
  });

  test("a row links its item and shows the bot that asked, the ask and how long it has waited", () => {
    render(
      <WaitingOnYou
        answers={noAnswers}
        waitingOnYou={{
          total: 1,
          groups: [
            {
              product: trail,
              items: [waiting("TRL-67", 72, { waitingSetBy: beta })],
            },
          ],
        }}
        now={now}
      />,
    );
    const row = section().querySelector(
      '[data-item-key="TRL-67"]',
    ) as HTMLElement;
    expect(
      within(row).getByRole("link", { name: "TRL-67 Title of TRL-67" }),
    ).toHaveAttribute("href", "/products/TRL/67");
    expect(within(row).getByText(beta.name.slice(0, 1))).toBeInTheDocument();
    expect(within(row).getByText("The ask on TRL-67")).toBeInTheDocument();
    // the abbreviation is for the eye; a screen reader hears the words
    const seen = row.cloneNode(true) as HTMLElement;
    for (const hidden of seen.querySelectorAll(".sr-only")) hidden.remove();
    expect(seen).toHaveTextContent(/waiting 3d\b/);
    const short = within(row).getAllByText("3d");
    for (const s of short) expect(s).toHaveAttribute("aria-hidden", "true");
    for (const long of within(row).getAllByText("3 days"))
      expect(long).toHaveClass("sr-only");
    // no pill: the section already says whom they wait on
    expect(row.querySelector("[data-waiting-mark]")).toBeNull();
  });

  test(`shows ${WAITING_ON_YOU_CAP} rows; the rest wait behind Show more, and Show fewer puts them back`, async () => {
    const user = userEvent.setup();
    render(
      <WaitingOnYou answers={noAnswers} waitingOnYou={viewOf(11)} now={now} />,
    );
    expect(shownKeys()).toEqual(["TRL-67", "JOB-1", "JOB-2", "JOB-3", "JOB-4"]);
    expect(within(section()).queryByText("Title of JOB-5")).toBeNull();
    const more = within(section()).getByRole("button", { name: "Show 7 more" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    await user.click(more);
    expect(shownKeys()).toHaveLength(12);
    const fewer = within(section()).getByRole("button", { name: "Show fewer" });
    expect(fewer).toHaveAttribute("aria-expanded", "true");
    await user.click(fewer);
    expect(shownKeys()).toHaveLength(WAITING_ON_YOU_CAP);
  });

  test("a group the cap leaves empty keeps no heading", () => {
    render(
      <WaitingOnYou
        answers={noAnswers}
        waitingOnYou={{
          total: 7,
          groups: [
            {
              product: trail,
              items: Array.from({ length: 6 }, (_, i) =>
                waiting(`TRL-${i + 1}`, 10 - i),
              ),
            },
            { product: jobSearch, items: [waiting("JOB-1", 1)] },
          ],
        }}
        now={now}
      />,
    );
    expect(
      within(section()).queryByRole("heading", { name: /^Job search/ }),
    ).toBeNull();
  });

  test("past the server's cap the heading counts every match while Show more counts the rows loaded", async () => {
    const user = userEvent.setup();
    const view = viewOf(6);
    render(
      <WaitingOnYou
        answers={noAnswers}
        waitingOnYou={{ ...view, total: 140 }}
        now={now}
      />,
    );
    expect(
      within(section()).getByRole("heading", { level: 2 }),
    ).toHaveTextContent("Waiting on you 140");
    await user.click(
      within(section()).getByRole("button", { name: "Show 2 more" }),
    );
    expect(shownKeys()).toHaveLength(7);
    expect(
      within(section()).queryByRole("button", { name: /Show \d+ more/ }),
    ).toBeNull();
  });

  test("five or fewer rows need no button", () => {
    render(
      <WaitingOnYou answers={noAnswers} waitingOnYou={viewOf(4)} now={now} />,
    );
    expect(
      within(section()).queryByRole("button", { name: /^Show/ }),
    ).toBeNull();
  });

  test("a row that wasn't there on the last read arrives fresh", () => {
    const { rerender } = render(
      <WaitingOnYou answers={noAnswers} waitingOnYou={viewOf(1)} now={now} />,
    );
    expect(section().querySelectorAll(".row-fresh")).toHaveLength(0);
    rerender(
      <WaitingOnYou answers={noAnswers} waitingOnYou={viewOf(2)} now={now} />,
    );
    expect(
      [...section().querySelectorAll<HTMLElement>(".row-fresh")].map(
        (row) => row.dataset.itemKey,
      ),
    ).toEqual(["JOB-2"]);
  });
});
