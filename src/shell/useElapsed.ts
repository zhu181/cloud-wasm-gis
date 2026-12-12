// Elapsed time for a run in flight. One implementation, two readers (the Run
// bar and the Worker panel), and it ticks only while something is running: an
// idle tab must not wake up twice a second to redraw a frozen number.

import { useEffect, useState } from "react";

export function useElapsed(active: boolean, startedAt: number | null): number | null {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!active || startedAt === null) return;
    const id = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, [active, startedAt]);

  return active && startedAt !== null ? Math.max(0, now - startedAt) : null;
}
