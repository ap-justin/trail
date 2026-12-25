import { useCallback, useEffect, useRef, useState } from "react";

/** Long enough to be read out behind whatever is being read, then the region is empty again. */
const SPOKEN_MS = 5000;

/** Lines for a live region, each there for a while. A line said twice is read twice. */
export function useSpoken() {
  const [lines, setLines] = useState<readonly { id: number; text: string }[]>(
    [],
  );
  const lastId = useRef(0);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const running = timers.current;
    return () => {
      for (const timer of running) clearTimeout(timer);
    };
  }, []);
  const say = useCallback((...texts: string[]) => {
    if (texts.length === 0) return;
    const said = texts.map((text) => ({ id: ++lastId.current, text }));
    setLines((now) => [...now, ...said]);
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      setLines((now) => now.filter((line) => !said.includes(line)));
    }, SPOKEN_MS);
    timers.current.add(timer);
  }, []);
  return [lines, say] as const;
}
