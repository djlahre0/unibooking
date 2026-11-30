import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { ActionResult } from './result';

/**
 * Runs the explorer's calls: which sections have one in flight, how long the
 * last one took, and where its answer goes.
 *
 * `scope` is whatever the answers belong to: the selected provider. Two things
 * depend on getting this right, and a single shared "loading" value got both
 * wrong:
 *
 *  - In-flight state is counted PER SECTION. Start a create, switch tab, run a
 *    search: with one slot the search took it over, the Create button came back
 *    to life mid-request, and a second click booked twice.
 *  - An answer is delivered only if the scope is still the one it was asked
 *    under. Switch provider while a list is loading and the old account's rows
 *    used to land under the new provider's heading.
 */
export function useSectionCalls(scope: string) {
  const [inFlight, setInFlight] = useState<Readonly<Record<string, number>>>({});
  const [elapsedMs, setElapsedMs] = useState<Record<string, number>>({});

  // A layout effect, not a passive one: every layout effect in a commit runs
  // before any passive effect in it. Tabs load themselves from their own
  // passive effects when the provider changes, and React runs a child's passive
  // effects before its parent's: with `useEffect` here, a tab asked under the
  // OLD scope and its answer was then dropped as stale.
  const current = useRef(scope);
  useLayoutEffect(() => {
    current.current = scope;
  }, [scope]);

  const busy = useCallback((section: string) => (inFlight[section] ?? 0) > 0, [inFlight]);

  const wrap = useCallback(
    async (
      section: string,
      fn: () => Promise<ActionResult>,
      setter: (r: ActionResult) => void,
    ): Promise<void> => {
      const askedUnder = current.current;
      const count = (by: number) =>
        setInFlight((prev) => ({ ...prev, [section]: Math.max(0, (prev[section] ?? 0) + by) }));

      count(1);
      const startedAt = performance.now();
      let result: ActionResult;
      try {
        result = await fn();
      } catch (e) {
        result = { ok: false, error: { message: String(e) } };
      }
      if (current.current === askedUnder) {
        setter(result);
        setElapsedMs((prev) => ({ ...prev, [section]: performance.now() - startedAt }));
      }
      count(-1);
    },
    [],
  );

  return { wrap, busy, elapsedMs };
}
