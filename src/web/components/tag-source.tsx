import { createContext, type ReactNode, useContext } from "react";
import type { WebItemLinkView, WebTagBotsView } from "@/lib/api-types";

/** Reads what a comment on an item can tag. */
export type TagSource = {
  /** The bots, and the keys that start an item's key; read as a field comes up, before any @. */
  bots: (itemKey: string) => Promise<WebTagBotsView>;
  /** The items for what was typed after the @, "" for a bare one. */
  items: (itemKey: string, typed: string) => Promise<WebItemLinkView[]>;
};

const TagSourceContext = createContext<TagSource | null>(null);

/** Gives the comment and answer fields inside it their @ list; without one they are plain fields. */
export function TagSourceProvider({
  source,
  children,
}: {
  source: TagSource;
  children: ReactNode;
}) {
  return <TagSourceContext value={source}>{children}</TagSourceContext>;
}

export const useTagSource = () => useContext(TagSourceContext);
