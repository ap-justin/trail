import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { TagField } from "@/components/tag-field";
import { type TagSource, TagSourceProvider } from "@/components/tag-source";
import type {
  WebActorView,
  WebItemLinkView,
  WebTagBotsView,
} from "@/lib/api-types";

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
/** The one highlighted row, which must also be the one the field names. */
const marked = () => {
  const [row, ...more] = screen.queryAllByRole("option", { selected: true });
  expect(more).toEqual([]);
  expect(field().getAttribute("aria-activedescendant")).toBe(row?.id ?? null);
  return row?.getAttribute("aria-label");
};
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

  test("a bare @ lists five bots at most", async () => {
    const user = userEvent.setup();
    renderField({
      bots: async () => ({
        bots: [...bots, bot("Maya"), bot("Nix")],
        productKeys: [],
      }),
      items: async () => [],
    });
    await user.type(field(), "@");
    await listed(...all, "Maya, bot");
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

  test("the bot called exactly what was typed comes before longer names", async () => {
    const user = userEvent.setup();
    renderField({
      bots: async () => ({
        bots: [bot("Scout Two"), bot("Scout")],
        productKeys: [],
      }),
    });
    await user.type(field(), "@scout");
    await listed("Scout, bot", "Scout Two, bot");
    await user.keyboard("{Enter}");
    expect(field()).toHaveValue("@Scout ");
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

  const late = item("ORC-9", "Scout reports late");
  const lateRow = "ORC-9, Open, Scout reports late";

  test("a bot's whole name and a space close the list, and going back into the name lists again", async () => {
    const user = userEvent.setup();
    renderField({ items: async () => [late] });
    await user.type(field(), "@scout");
    await listed("Scout, bot, PM, Orchard", lateRow);
    await user.keyboard(" ");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    await user.keyboard("{Backspace}");
    await listed("Scout, bot, PM, Orchard", lateRow);
    await user.keyboard(" {Enter}");
    expect(field()).toHaveValue("@scout \n");
  });

  test("a whole name or key with punctuation or a space after it is no search, whatever a title holds", async () => {
    const user = userEvent.setup();
    const { items: read } = renderField({
      items: async (_, typed) =>
        typed === "" ? [] : [item("ORC-300", "Scout: ORC-214 follow-up")],
    });
    for (const text of ["(@scout)", "@Scout:", "@ORC-214.", "@orc-214 "]) {
      await user.clear(field());
      await user.type(field(), text.slice(0, -1));
      await screen.findByRole("listbox");
      const asked = read.mock.calls.length;
      await user.keyboard(`${text.slice(-1)}{Enter}`);
      expect(field()).toHaveValue(`${text}\n`);
      expect(read).toHaveBeenCalledTimes(asked);
    }
  });

  test("a bot's name and a space list on while a longer name starts with them", async () => {
    const user = userEvent.setup();
    renderField({
      bots: async () => ({
        bots: [bot("Scout"), bot("Scout Two")],
        productKeys: [],
      }),
      items: async () => [late],
    });
    await user.type(field(), "@Scout ");
    await listed("Scout Two, bot", lateRow);
    await user.keyboard("two");
    await listed("Scout Two, bot", lateRow);
    await user.keyboard(" ");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });

  test("a bot's name typed before the bots are read closes the list as they arrive", async () => {
    const user = userEvent.setup();
    let arrive = (_: WebTagBotsView) => {};
    const read = new Promise<WebTagBotsView>((resolve) => {
      arrive = resolve;
    });
    renderField({ bots: () => read, items: async () => [late] });
    await user.type(field(), "@Scout ");
    await listed(lateRow);
    await act(async () => arrive({ bots, productKeys: [] }));
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    await user.keyboard("{Enter}");
    expect(field()).toHaveValue("@Scout \n");
  });

  test("a picked name keeps its @ closed until it is deleted, then the @ lists again", async () => {
    const user = userEvent.setup();
    renderField();
    await user.type(field(), "@sc");
    await listed("Scout, bot, PM, Orchard");
    await user.keyboard("{Enter}{Backspace}");
    expect(field()).toHaveValue("@Scout");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    await user.keyboard("{Backspace}".repeat(5));
    expect(field()).toHaveValue("@");
    await user.keyboard("atl");
    await listed(all[0] as string);
  });

  test("an @ closed with Escape stays closed when text before it moves it", async () => {
    const user = userEvent.setup();
    renderField();
    await user.type(field(), "@sc");
    await listed("Scout, bot, PM, Orchard");
    await user.keyboard("{Escape}{Home}Hi {End}{Backspace}");
    expect(field()).toHaveValue("Hi @s");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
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

  test("Enter is a new line while the items listed are only those for other text", async () => {
    const user = userEvent.setup();
    const { read, answer } = held();
    renderField({ items: read });
    await user.type(field(), "@");
    await listed(...all);
    await answer("", items);
    await user.keyboard("maya");
    expect(options()).toEqual(allItems);
    expect(marked()).toBeUndefined();
    await user.keyboard("{Enter}");
    expect(field()).toHaveValue("@maya\n");
  });

  test("of the items for other text only a match is picked, until the answer makes every row one", async () => {
    const user = userEvent.setup();
    const { read, answer } = held();
    renderField({ items: read });
    await user.type(field(), "@");
    await listed(...all);
    await answer("", items);
    await user.keyboard("l");
    expect(marked()).toBe(all[0]);
    await user.keyboard("{ArrowDown}");
    expect(marked()).toBe(allItems[2]);
    await user.click(screen.getByRole("option", { name: allItems[0] }));
    expect(field()).toHaveValue("@l");
    expect(marked()).toBe(allItems[2]);
    // found by a key it had before, which nothing in the row shows
    await answer("l", [items[2] as WebItemLinkView, item("ORC-7", "Renamed")]);
    await user.keyboard("{ArrowDown}");
    expect(marked()).toBe("ORC-7, Open, Renamed");
    await user.keyboard("{Enter}");
    expect(field()).toHaveValue("ORC-7 ");
  });

  test("a letter puts a moved highlight back on the first row that can be picked", async () => {
    const user = userEvent.setup();
    const { read, answer } = held();
    renderField({ items: read });
    await user.type(field(), "@");
    await listed(...all);
    await answer("", items);
    await user.keyboard("{ArrowUp}");
    expect(marked()).toBe(allItems[2]);
    // the item still matches, below a bot that does too
    await user.keyboard("l");
    expect(options()).toEqual([all[0], ...allItems]);
    expect(marked()).toBe(all[0]);
    await user.keyboard("{Tab}");
    expect(field()).toHaveValue("@Atlas ");
  });

  test("a whole key picks only its own item while the items listed are those for its start", async () => {
    const user = userEvent.setup();
    const { read, answer } = held();
    const longer = item("ORC-2145", "Crates lost");
    renderField({ items: read });
    await user.type(field(), "@ORC-21");
    await answer("ORC-21", [longer, items[1] as WebItemLinkView]);
    expect(marked()).toBe("ORC-2145, Open, Crates lost");
    await user.keyboard("4");
    expect(marked()).toBe(allItems[1]);
    await user.clear(field());
    await user.type(field(), "@ORC-21");
    await answer("ORC-21", [longer]);
    await user.keyboard("4{Enter}");
    expect(field()).toHaveValue("@ORC-214\n");
  });

  /** The line under "No results": those words alone are also in the screen reader's region. */
  const nothingFound = () => screen.queryByText(/^Only bots that can open/);

  test("No results stays up while more letters wait for their answer, until a space", async () => {
    const user = userEvent.setup();
    const { read, answer } = held();
    renderField({ items: read });
    await user.type(field(), "@zeb");
    await answer("zeb", []);
    const said = nothingFound();
    expect(said).toBeInTheDocument();
    await user.keyboard("r");
    expect(said).toBeInTheDocument();
    await answer("zebr", []);
    expect(said).toBeInTheDocument();
    await user.keyboard(" ");
    expect(nothingFound()).not.toBeInTheDocument();
  });

  test("No results waits for the answer when the text before it had rows, or may match more", async () => {
    const user = userEvent.setup();
    const { read, answer } = held();
    renderField({ items: read });
    await user.type(field(), "@sc");
    await listed("Scout, bot, PM, Orchard");
    await answer("sc", []);
    await user.keyboard("x");
    expect(nothingFound()).not.toBeInTheDocument();
    await answer("scx", []);
    expect(nothingFound()).toBeInTheDocument();
    await user.clear(field());
    await user.type(field(), "@low");
    await answer("low", [items[2] as WebItemLinkView]);
    await user.keyboard("x");
    await answer("lowx", []);
    expect(nothingFound()).toBeInTheDocument();
    await user.keyboard("{Backspace}");
    expect(nothingFound()).not.toBeInTheDocument();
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

  test.each([
    [
      "Try again",
      (user: UserEvent) =>
        user.click(screen.getByRole("button", { name: "Try again" })),
    ],
    ["a new @", (user: UserEvent) => user.keyboard(" @sc")],
  ])("bots that couldn't be read are read again by %s", async (_, again) => {
    const user = userEvent.setup();
    let down = true;
    const read = async <T,>(found: T) => {
      if (down) throw new Error("down");
      return found;
    };
    renderField({
      bots: () => read({ bots, productKeys: [] }),
      items: () => read([]),
    });
    await user.type(field(), "@sc");
    await screen.findByText("Couldn't search");
    down = false;
    await again(user);
    await listed("Scout, bot, PM, Orchard");
  });

  test("what the list holds is said once typing rests", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    renderField();
    const region = document.querySelector('[aria-live="polite"]');
    const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    // not user-event: its own waits would sit on the faked timers
    const type = async (text: string) => {
      fireEvent.change(field(), { target: { value: text } });
      await wait(0);
    };
    await wait(0);
    await type("@lo");
    await wait(400);
    // the list holds the same, and the letter still starts the pause again
    await type("@low");
    await wait(499);
    expect(region).toBeEmptyDOMElement();
    await wait(1);
    expect(region).toHaveTextContent(/^1 item$/);
  });
});
