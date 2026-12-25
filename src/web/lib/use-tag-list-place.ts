import { type RefObject, useEffect, useLayoutEffect, useState } from "react";

/** The bar over every page, which stays above the list. */
const TOP_BAR = 48;
/** The tab bar under every page below `lg`, while no keyboard covers it. */
const TAB_BAR = 56;
/** Between the field and the list, and at least that at the list's other end. */
const GAP = 6;
/** Under the field, above the keyboard. */
const FIELD_GAP = 8;
/** With less room than this on its side of the field, the list takes another place. */
const ROOM_MIN = 160;
const WIDE_MAX = 320;
/** How much a list gives up so that it ends inside a row's words, which shows there is more. */
const CUT = 20;

const isWide = () => window.matchMedia("(min-width: 64rem)").matches;

/** The part of the page a person sees: what a keyboard on the screen leaves. */
function visible() {
  const view = window.visualViewport;
  const top = view?.offsetTop ?? 0;
  const bottom = top + (view?.height ?? window.innerHeight);
  // a browser's own bars take far less than a keyboard does, and zooming in takes nothing
  const keyboard =
    view != null && window.innerHeight - view.height * view.scale > 100;
  return { top: Math.max(TOP_BAR, top), bottom, keyboard };
}

/**
 * Below `lg`, scrolls the page so the field, with the box drawn around it, ends just above the
 * keyboard, which leaves the list the most room.
 */
export function scrollFieldDown(field: HTMLElement) {
  if (isWide() || !window.visualViewport) return;
  // at the page's end only this moves the view on, over the part the keyboard covers
  if (visible().keyboard) field.scrollIntoView({ block: "end" });
  const { bottom, keyboard } = visible();
  const end = keyboard ? bottom : bottom - TAB_BAR;
  window.scrollBy(0, boxOf(field).bottom + FIELD_GAP - end);
}

/** The box drawn around the field, when more than its text is in it; else the field. */
const boxOf = (field: HTMLElement) =>
  (
    field.closest<HTMLElement>("[data-tag-box]") ?? field
  ).getBoundingClientRect();

/** Whether a keyboard drawn on the screen is up, or none will be. */
export const keyboardSettled = () =>
  visible().keyboard || !window.matchMedia("(pointer: coarse)").matches;

/** Keeps the field just above a keyboard that comes up, or changes height, while it has focus. */
export function useFieldAboveKeyboard(
  fieldRef: RefObject<HTMLTextAreaElement | null>,
) {
  useEffect(() => {
    const view = window.visualViewport;
    const follow = () => {
      const field = fieldRef.current;
      if (field && document.activeElement === field && keyboardSettled())
        scrollFieldDown(field);
    };
    view?.addEventListener("resize", follow);
    return () => view?.removeEventListener("resize", follow);
  }, [fieldRef]);
}

/** Where the field's last line of text starts. */
function lastLineTop(field: HTMLTextAreaElement): number {
  const style = getComputedStyle(field);
  const copy = document.createElement("div");
  copy.style.cssText =
    "position:absolute;visibility:hidden;white-space:pre-wrap;overflow-wrap:break-word";
  copy.style.font = style.font;
  copy.style.letterSpacing = style.letterSpacing;
  copy.style.width = `${field.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight)}px`;
  // an empty last line has a height only with something on it
  copy.textContent = `${field.value}\u200b`;
  document.body.append(copy);
  const text = copy.getBoundingClientRect().height;
  copy.remove();
  return (
    field.getBoundingClientRect().top +
    Number.parseFloat(style.paddingTop) +
    text -
    Number.parseFloat(style.lineHeight) -
    field.scrollTop
  );
}

/** `room`, or less where a list of that height would end between two rows and look whole. */
function cutInsideRow(list: HTMLElement, room: number): number {
  if (list.scrollHeight <= room) return room;
  // from the list, which they are positioned in; unlike a client rect, whole while it scales in
  const rows = [...list.querySelectorAll<HTMLElement>("[data-row-text]")].map(
    ({ offsetTop, offsetHeight }) => ({
      top: offsetTop,
      bottom: offsetTop + offsetHeight,
    }),
  );
  const inside = (end: number) =>
    rows.some(({ top, bottom }) => end > top + 4 && end < bottom - 2);
  return [room, room - CUT, room - 2 * CUT].find(inside) ?? room;
}

type Place = {
  left: number;
  width: number;
  /** The list's edge at the field. */
  edge: number;
  above: boolean;
  maxHeight: number;
};

function placeOf(field: HTMLTextAreaElement, list: HTMLElement): Place {
  const box = boxOf(field);
  const { top, bottom } = visible();
  const over = box.top - GAP - (top + GAP);
  const at = { left: box.left, width: box.width };
  if (isWide()) {
    const under = bottom - GAP - (box.bottom + GAP);
    const above = over >= ROOM_MIN || over >= under;
    return {
      ...at,
      above,
      edge: above ? box.top - GAP : box.bottom + GAP,
      maxHeight: Math.min(WIDE_MAX, above ? over : under),
    };
  }
  // too little room, as on a phone on its side: over the field, down to the line being written
  const edge = over >= ROOM_MIN ? box.top - GAP : lastLineTop(field);
  return {
    ...at,
    above: true,
    edge,
    maxHeight: cutInsideRow(list, edge - (top + GAP)),
  };
}

const same = (a: Place | null, b: Place) =>
  a !== null &&
  (Object.keys(b) as (keyof Place)[]).every((key) => a[key] === b[key]);

/** Where a list on the page goes beside its field, followed as either, the page or the keyboard moves. */
export function useTagListPlace(
  shown: boolean,
  fieldRef: RefObject<HTMLTextAreaElement | null>,
  listRef: RefObject<HTMLElement | null>,
): Place | null {
  const [place, setPlace] = useState<Place | null>(null);
  useLayoutEffect(() => {
    if (!shown) return;
    const follow = () => {
      if (!fieldRef.current || !listRef.current) return;
      const next = placeOf(fieldRef.current, listRef.current);
      setPlace((current) => (same(current, next) ? current : next));
    };
    follow();
    const observer = new ResizeObserver(follow);
    if (fieldRef.current) observer.observe(fieldRef.current);
    // what the list holds changes without its box changing
    const contents = new MutationObserver(follow);
    if (listRef.current)
      contents.observe(listRef.current, { childList: true, subtree: true });
    const view = window.visualViewport;
    window.addEventListener("resize", follow);
    window.addEventListener("scroll", follow, { capture: true, passive: true });
    view?.addEventListener("resize", follow);
    view?.addEventListener("scroll", follow);
    return () => {
      observer.disconnect();
      contents.disconnect();
      window.removeEventListener("resize", follow);
      window.removeEventListener("scroll", follow, { capture: true });
      view?.removeEventListener("resize", follow);
      view?.removeEventListener("scroll", follow);
    };
  }, [shown, fieldRef, listRef]);
  return place;
}
