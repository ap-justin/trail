import { describe, expect, test } from "vitest";
import {
  itemSearchOf,
  validateFeedSearch,
  validateItemSearch,
} from "@/lib/item-search";

describe("an item list's deep link", () => {
  test("a note status with no type is All", () => {
    expect(validateItemSearch({ status: "current" })).toEqual({
      status: undefined,
      type: undefined,
    });
  });

  test("a work status under Notes is All notes", () => {
    expect(validateItemSearch({ type: "note", status: "open" })).toEqual({
      status: undefined,
      type: "note",
    });
  });

  test("an unknown type is All, and a work status stays valid under All", () => {
    expect(validateItemSearch({ type: "memo", status: "open" })).toEqual({
      status: "open",
      type: undefined,
    });
  });

  test("a note status under a work type is All of that type", () => {
    expect(validateItemSearch({ type: "issue", status: "current" })).toEqual({
      status: undefined,
      type: "issue",
    });
  });

  test("?waitingOn= is kept trimmed, with its casing", () => {
    expect(validateItemSearch({ waitingOn: "  Justin " }).waitingOn).toBe(
      "Justin",
    );
  });

  test("an empty or blank ?waitingOn= is unset", () => {
    expect(validateItemSearch({ waitingOn: "" }).waitingOn).toBeUndefined();
    expect(validateItemSearch({ waitingOn: "   " }).waitingOn).toBeUndefined();
    expect(validateItemSearch({ waitingOn: ["a"] }).waitingOn).toBeUndefined();
  });

  test("a status the type has is kept", () => {
    expect(validateItemSearch({ type: "note", status: "current" })).toEqual({
      status: "current",
      type: "note",
    });
    expect(validateItemSearch({ type: "note", status: "archived" })).toEqual({
      status: "archived",
      type: "note",
    });
    expect(validateItemSearch({ type: "todo", status: "done" })).toEqual({
      status: "done",
      type: "todo",
    });
  });
});

describe("the feed's deep link", () => {
  test("a type of note is kept, as issue and todo are", () => {
    for (const type of ["note", "issue", "todo"]) {
      expect(validateFeedSearch({ type }).type, type).toBe(type);
    }
  });

  test("an unknown type is All", () => {
    expect(validateFeedSearch({ type: "memo" }).type).toBeUndefined();
    expect(validateFeedSearch({ type: "epic" }).type).toBeUndefined();
  });

  test("a status is not a feed filter, whatever the type", () => {
    expect(validateFeedSearch({ type: "note", status: "archived" })).toEqual({
      actor: undefined,
      product: undefined,
      project: undefined,
      type: "note",
    });
  });
});

describe("the filters back to search params", () => {
  test("a note type keeps its status in the URL", () => {
    expect(itemSearchOf({ type: "note", status: "archived" })).toEqual({
      type: "note",
      status: "archived",
    });
    expect(itemSearchOf({ type: "note", status: "current" })).toEqual({
      type: "note",
      status: "current",
    });
  });

  test("All notes leaves the status out, and All leaves both out", () => {
    expect(itemSearchOf({ type: "note", status: null })).toStrictEqual({
      type: "note",
    });
    expect(itemSearchOf({ type: null, status: null })).toStrictEqual({});
  });

  test("what it writes is what the validator reads back", () => {
    const filters = { type: "note", status: "archived" } as const;
    expect(validateItemSearch(itemSearchOf(filters))).toEqual(filters);
  });
});
