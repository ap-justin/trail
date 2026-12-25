import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, test, vi } from "vitest";
import { TagField } from "@/components/tag-field";
import { type TagSource, TagSourceProvider } from "@/components/tag-source";
import type { WebActorView, WebItemLinkView } from "@/lib/api-types";

const bot = (name: string, title: string | null = null): WebActorView => ({
  id: `bot-${name}`,
  name,
  kind: "bot",
  photoUrl: null,
  title,
});
const item = (
  key: string,
  title: string,
  status: WebItemLinkView["status"] = "open",
): WebItemLinkView => ({ key, title, type: "issue", status });

const bots = [
  bot("Atlas", "Backend, Orchard"),
  bot("Scout", "PM, Orchard"),
  bot("Juniper"),
  bot("Iris"),
];
const items = [
  item("ORC-2", "Pick a color", "done"),
  item("ORC-214", "Crates counted twice", "in_progress"),
  item("HAR-42", "Low tide on the home page"),
];

/** As the server answers: keys that start with what was typed, or a word of the title that does. */
const answerTo = (typed: string) =>
  items.filter(
    ({ key, title }) =>
      key.toLowerCase().startsWith(typed.toLowerCase()) ||
      ` ${title.toLowerCase()}`.includes(` ${typed.toLowerCase()}`),
  );

function Box({
  source,
  initial,
  onSubmit,
}: {
  source: TagSource;
  initial: string;
  onSubmit: () => void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <TagSourceProvider source={source}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit();
        }}
      >
        <label htmlFor="field">Comment</label>
        <TagField
          itemKey="ORC-231"
          id="field"
          value={value}
          onValueChange={setValue}
        />
        <button type="submit">Post</button>
      </form>
    </TagSourceProvider>
  );
}

function renderField(
  source: Partial<TagSource> = {},
  { initial = "", onSubmit = () => {} } = {},
) {
  const items = vi.fn<TagSource["items"]>(
    source.items ?? (async (_, typed) => answerTo(typed)),
  );
  const read: TagSource = {
    bots: async () => ({ bots, productKeys: ["ORC", "HAR"] }),
    ...source,
    items,
  };
  render(<Box source={read} initial={initial} onSubmit={onSubmit} />);
  return { items };
}

const field = () => screen.getByRole("textbox", { name: "Comment" });
const options = () =>
  screen.queryAllByRole("option").map((o) => o.getAttribute("aria-label"));
const marked = () =>
  document
    .getElementById(field().getAttribute("aria-activedescendant") ?? "")
    ?.getAttribute("aria-label");
const listed = (...names: string[]) =>
  waitFor(() => expect(options()).toEqual(names));

const all = [
  "Atlas, bot, Backend, Orchard",
  "Scout, bot, PM, Orchard",
  "Juniper, bot",
  "Iris, bot",
];
const allItems = [
  "ORC-2, Done, Pick a color",
  "ORC-214, In progress, Crates counted twice",
  "HAR-42, Open, Low tide on the home page",
];

describe("opening", () => {
  test("a bare @ lists the bots as they came, then the items", async () => {
    const user = userEvent.setup();
    const { items: read } = renderField();
    await user.type(field(), "Ask @");
    await listed(...all, ...allItems);
    expect(read).toHaveBeenCalledExactlyOnceWith("ORC-231", "");
    expect(field()).toHaveFocus();
    expect(marked()).toBe(all[0]);
  });

  test("an @ inside a word lists nothing, one after a bracket or a line break does", async () => {
    const user = userEvent.setup();
    renderField();
    await user.type(field(), "a@sc");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    await user.type(field(), " (@sc");
    await listed("Scout, bot, PM, Orchard");
    await user.clear(field());
    await user.type(field(), "First{Enter}@sc");
    await listed("Scout, bot, PM, Orchard");
  });

  test("names that start with the letters come before names that hold them", async () => {
    const user = userEvent.setup();
    renderField();
    await user.type(field(), "@s");
    await listed("Scout, bot, PM, Orchard", all[0] as string, "Iris, bot");
  });

  test("the start of a key lists items alone, and a bot called just that", async () => {
    const user = userEvent.setup();
    renderField({
      bots: async () => ({
        bots: [...bots, bot("Orc"), bot("Orchid")],
        productKeys: ["ORC"],
      }),
    });
    await user.type(field(), "@orc");
    await listed("Orc, bot", allItems[0] as string, allItems[1] as string);
    await user.type(field(), "-2");
    await listed(allItems[0] as string, allItems[1] as string);
  });
});

describe("picking", () => {
  test("Enter puts the bot's name in the text, and neither posts nor adds a line", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    renderField({}, { onSubmit });
    await user.type(field(), "Ask @sc");
    await listed("Scout, bot, PM, Orchard");
    await user.keyboard("{Enter}");
    expect(field()).toHaveValue("Ask @Scout ");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
    // the tag is in: going on after it lists nothing again
    await user.keyboard("this");
    expect(field()).toHaveValue("Ask @Scout this");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });

  test("the arrows move one highlight around the ends, and Tab picks an item by its key alone", async () => {
    const user = userEvent.setup();
    renderField();
    await user.type(field(), "See @");
    await listed(...all, ...allItems);
    await user.keyboard("{ArrowUp}");
    expect(marked()).toBe(allItems[2]);
    await user.keyboard("{ArrowDown}{ArrowUp}{ArrowUp}");
    expect(marked()).toBe(allItems[1]);
    expect(screen.getAllByRole("option", { selected: true })).toHaveLength(1);
    await user.keyboard("{Tab}");
    expect(field()).toHaveValue("See ORC-214 ");
    expect(field()).toHaveFocus();
  });

  test("a click picks, keeps focus in the field and leaves the text after it with one space", async () => {
    const user = userEvent.setup();
    renderField({}, { initial: "Ask  about it" });
    await user.click(field());
    await user.type(field(), "@sc", { initialSelectionStart: 4 });
    await user.click(await screen.findByRole("option", { name: /Scout/ }));
    expect(field()).toHaveValue("Ask @Scout about it");
    expect(field()).toHaveFocus();
  });

  test("with nothing listed, Enter is a new line and Tab moves on", async () => {
    const user = userEvent.setup();
    renderField();
    await user.type(field(), "@zeb");
    expect(await screen.findByText("No results")).toBeInTheDocument();
    await user.keyboard("{Enter}");
    expect(field()).toHaveValue("@zeb\n");
    await user.tab();
    expect(screen.getByRole("button", { name: "Post" })).toHaveFocus();
  });

  test("a key pressed while an input method composes is not the list's", async () => {
    const user = userEvent.setup();
    renderField();
    await user.type(field(), "@sc");
    await listed("Scout, bot, PM, Orchard");
    act(() => {
      field().dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(field()).toHaveValue("@sc");
    expect(options()).toHaveLength(1);
  });
});

describe("closing", () => {
  test("Escape keeps the text and closes the list alone; the same @ stays closed, a new one opens", async () => {
    const user = userEvent.setup();
    const outer = vi.fn();
    document.addEventListener("keydown", outer);
    renderField();
    await user.type(field(), "@sc");
    await listed("Scout, bot, PM, Orchard");
    outer.mockClear();
    await user.keyboard("{Escape}");
    expect(outer).not.toHaveBeenCalled();
    document.removeEventListener("keydown", outer);
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    await user.keyboard("o");
    expect(field()).toHaveValue("@sco");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    await user.keyboard(" @sc");
    await listed("Scout, bot, PM, Orchard");
  });

  test("the list goes when the @ is deleted, the cursor leaves the word or focus leaves the field", async () => {
    const user = userEvent.setup();
    renderField();
    await user.type(field(), "Hi @s");
    await screen.findByRole("listbox");
    await user.keyboard("{Backspace}{Backspace}");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    await user.keyboard("@s");
    await screen.findByRole("listbox");
    await user.keyboard("{ArrowLeft}{ArrowLeft}");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    await user.keyboard("{End}c");
    await screen.findByRole("listbox");
    await user.click(screen.getByRole("button", { name: "Post" }));
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });

  test("a space goes on while something matches, then the rest of the line asks for nothing", async () => {
    const user = userEvent.setup();
    const { items: read } = renderField();
    await user.type(field(), "@low tide");
    await listed(allItems[2] as string);
    await user.type(field(), " x");
    await waitFor(() =>
      expect(screen.queryByRole("listbox")).not.toBeInTheDocument(),
    );
    expect(screen.queryByText("No results")).not.toBeInTheDocument();
    const asked = read.mock.calls.length;
    await user.type(field(), "yz and more");
    expect(read).toHaveBeenCalledTimes(asked);
  });
});

describe("answers", () => {
  /** Items that answer only when told to. */
  const held = () => {
    const answer = new Map<string, (items: WebItemLinkView[]) => void>();
    const read = (_: string, typed: string) =>
      new Promise<WebItemLinkView[]>((resolve) => answer.set(typed, resolve));
    return {
      read,
      answer: (typed: string, found: WebItemLinkView[]) =>
        act(async () => answer.get(typed)?.(found)),
    };
  };

  test("an answer for what was typed before doesn't replace the one for now", async () => {
    const user = userEvent.setup();
    const { read, answer } = held();
    renderField({ items: read });
    await user.type(field(), "@atl");
    const [atlas] = all as [string];
    await listed(atlas);
    await answer("atl", [item("ORC-5", "Atlantic")]);
    expect(options()).toEqual([atlas, "ORC-5, Open, Atlantic"]);
    await answer("a", [item("ORC-6", "Apples")]);
    expect(options()).toEqual([atlas, "ORC-5, Open, Atlantic"]);
  });

  test("the last items stay until the next arrive, and the first show their bots at once", async () => {
    const user = userEvent.setup();
    const { read, answer } = held();
    renderField({ items: read });
    await user.type(field(), "@");
    await listed(...all);
    await answer("", items);
    await user.type(field(), "l");
    expect(options()).toEqual([all[0], ...allItems]);
    await answer("l", [items[2] as WebItemLinkView]);
    expect(options()).toEqual([all[0], allItems[2]]);
  });

  test("nothing found says who is listed, but for a key only that there is nothing", async () => {
    const user = userEvent.setup();
    renderField();
    await user.type(field(), "@zeb");
    expect(await screen.findByText("No results")).toBeInTheDocument();
    expect(
      screen.getByText("Only bots that can open this item are listed."),
    ).toBeInTheDocument();
    await user.clear(field());
    await user.type(field(), "@ORC-9");
    expect(await screen.findByText("No results")).toBeInTheDocument();
    expect(screen.queryByText(/Only bots/)).not.toBeInTheDocument();
  });

  test("a failed read keeps the bots and offers another try", async () => {
    const user = userEvent.setup();
    let down = true;
    renderField({
      items: async (_, typed) => {
        if (down) throw new Error("down");
        return answerTo(typed);
      },
    });
    await user.type(field(), "@");
    expect(await screen.findByText("Couldn't search")).toBeInTheDocument();
    expect(options()).toEqual(all);
    down = false;
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await listed(...all, ...allItems);
    expect(field()).toHaveFocus();
  });

  test("what the list holds is said once typing rests", async () => {
    const user = userEvent.setup();
    renderField();
    await user.type(field(), "@");
    expect(await screen.findByText("4 bots, 3 items")).toHaveAttribute(
      "aria-live",
      "polite",
    );
  });
});
