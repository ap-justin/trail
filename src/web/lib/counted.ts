/** "1 bot", "15 bots", "1,204 bots": for a noun whose plural only adds an s. */
export const counted = (n: number, noun: string) =>
  `${n.toLocaleString("en-US")} ${noun}${n === 1 ? "" : "s"}`;
